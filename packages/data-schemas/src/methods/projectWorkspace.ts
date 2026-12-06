import type { Mongoose } from 'mongoose';

export interface WorkspaceProject {
  projectId: string;
  tenantId: string | null;
}

type WorkspaceFolder = {
  origin: 'created' | 'linked';
  identity: { device: string; inode: string; birth?: string };
};

type WorkspaceState =
  | { phase: 'reserved'; token: string }
  | ({ phase: 'active' } & WorkspaceFolder)
  | ({ phase: 'deleted'; deadline: Date } & WorkspaceFolder)
  | ({ phase: 'purging'; deadline: Date; token: string; leaseUntil: Date } & WorkspaceFolder);

export type WorkspaceClaim = WorkspaceProject & { path: string; state: WorkspaceState };

interface WorkspaceRegistry {
  _id: string;
  revision: number;
  claims: WorkspaceClaim[];
}

function find(claims: WorkspaceClaim[], project: WorkspaceProject): WorkspaceClaim | undefined {
  return claims.find(
    (claim) => claim.projectId === project.projectId && claim.tenantId === project.tenantId,
  );
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function replace(
  claims: WorkspaceClaim[],
  claim: WorkspaceClaim,
  state: WorkspaceState,
): WorkspaceClaim[] {
  return claims.map((item) => (item === claim ? { ...claim, state } : item));
}

function duplicate(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === 11000;
}

/**
 * Store claims for one configured root in a single document so parent/child conflicts
 * and lifecycle transitions serialize even on a standalone Mongo server. The root
 * key must identify the same filesystem across all instances of the deployment.
 */
export function createProjectWorkspaceMethods(mongoose: Mongoose) {
  const collection = () =>
    mongoose.connection
      .getClient()
      .db(mongoose.connection.name)
      .collection<WorkspaceRegistry>('projectworkspaces');

  async function change(
    root: string,
    mutate: (claims: WorkspaceClaim[]) => WorkspaceClaim[] | null,
  ): Promise<boolean> {
    const db = collection();
    for (let attempt = 0; attempt < 16; attempt++) {
      const current = await db.findOne({ _id: root });
      const claims = mutate(current?.claims ?? []);
      if (!claims) {
        return false;
      }
      if (!current) {
        try {
          await db.insertOne({ _id: root, revision: 1, claims });
          return true;
        } catch (error) {
          if (!duplicate(error)) {
            throw error;
          }
        }
      } else {
        const result = await db.updateOne(
          { _id: root, revision: current.revision },
          { $set: { claims }, $inc: { revision: 1 } },
        );
        if (result.modifiedCount === 1) {
          return true;
        }
      }
    }
    throw new Error('Project workspace registry did not settle');
  }

  return {
    async getProjectWorkspace(
      root: string,
      project: WorkspaceProject,
    ): Promise<WorkspaceClaim | null> {
      const current = await collection().findOne({ _id: root });
      return find(current?.claims ?? [], project) ?? null;
    },

    reserveProjectWorkspace(
      root: string,
      project: WorkspaceProject,
      path: string,
      token: string,
    ): Promise<boolean> {
      return change(root, (claims) => {
        if (find(claims, project) || claims.some((claim) => overlaps(claim.path, path))) {
          return null;
        }
        return [...claims, { ...project, path, state: { phase: 'reserved', token } }];
      });
    },

    activateProjectWorkspace(
      root: string,
      project: WorkspaceProject,
      token: string,
      folder: WorkspaceFolder,
    ): Promise<boolean> {
      return change(root, (claims) => {
        const claim = find(claims, project);
        if (claim?.state.phase !== 'reserved' || claim.state.token !== token) {
          return null;
        }
        return replace(claims, claim, { ...folder, phase: 'active' });
      });
    },

    releaseProjectWorkspaceReservation(
      root: string,
      project: WorkspaceProject,
      token: string,
    ): Promise<boolean> {
      return change(root, (claims) => {
        const claim = find(claims, project);
        if (claim?.state.phase !== 'reserved' || claim.state.token !== token) {
          return null;
        }
        return claims.filter((item) => item !== claim);
      });
    },

    scheduleProjectWorkspaceDeletion(
      root: string,
      project: WorkspaceProject,
      deadline: Date,
    ): Promise<boolean> {
      return change(root, (claims) => {
        const claim = find(claims, project);
        if (claim?.state.phase !== 'active') {
          return null;
        }
        return replace(claims, claim, { ...claim.state, phase: 'deleted', deadline });
      });
    },

    restoreProjectWorkspace(root: string, project: WorkspaceProject, now: Date): Promise<boolean> {
      return change(root, (claims) => {
        const claim = find(claims, project);
        if (claim?.state.phase !== 'deleted' || claim.state.deadline <= now) {
          return null;
        }
        const { origin, identity } = claim.state;
        return replace(claims, claim, { phase: 'active', origin, identity });
      });
    },

    async listDueProjectWorkspaces(
      root: string,
      now: Date,
      limit: number,
    ): Promise<WorkspaceClaim[]> {
      const current = await collection().findOne({ _id: root });
      return (current?.claims ?? [])
        .filter(({ state }) =>
          state.phase === 'deleted'
            ? state.deadline <= now
            : state.phase === 'purging' && state.deadline <= now && state.leaseUntil <= now,
        )
        .sort((a, b) => a.projectId.localeCompare(b.projectId))
        .slice(0, limit);
    },

    beginProjectWorkspacePurge(
      root: string,
      project: WorkspaceProject,
      now: Date,
      leaseUntil: Date,
      token: string,
    ): Promise<boolean> {
      return change(root, (claims) => {
        const claim = find(claims, project);
        const state = claim?.state;
        if (
          !claim ||
          !state ||
          (state.phase !== 'deleted' && state.phase !== 'purging') ||
          state.deadline > now ||
          (state.phase === 'purging' && state.leaseUntil > now)
        ) {
          return null;
        }
        return replace(claims, claim, { ...state, phase: 'purging', token, leaseUntil });
      });
    },

    finishProjectWorkspacePurge(
      root: string,
      project: WorkspaceProject,
      token: string,
    ): Promise<boolean> {
      return change(root, (claims) => {
        const claim = find(claims, project);
        if (claim?.state.phase !== 'purging' || claim.state.token !== token) {
          return null;
        }
        return claims.filter((item) => item !== claim);
      });
    },
  };
}

export type ProjectWorkspaceMethods = ReturnType<typeof createProjectWorkspaceMethods>;
