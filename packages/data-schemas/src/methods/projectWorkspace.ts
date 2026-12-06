import type { Mongoose } from 'mongoose';

export interface WorkspaceProject {
  projectId: string;
  tenantId: string | null;
}

type WorkspaceFolder = {
  origin: 'created' | 'linked';
  identity: { device: string; inode: string; birth?: string };
};

export type WorkspacePurgeAction = 'detach' | 'remove';

type WorkspaceState =
  | { phase: 'reserved'; token: string; share?: boolean }
  | ({ phase: 'active' } & WorkspaceFolder)
  | ({ phase: 'deleted'; deadline: Date } & WorkspaceFolder)
  | ({
      phase: 'purging';
      deadline: Date;
      token: string;
      leaseUntil: Date;
      action?: WorkspacePurgeAction;
    } & WorkspaceFolder);

export type WorkspaceClaim = WorkspaceProject & { path: string; state: WorkspaceState };

interface WorkspaceRegistry {
  _id: string;
  revision: number;
  claims?: WorkspaceClaim[];
  folders?: StoredFolder[];
}

type ReferenceState =
  | { phase: 'reserved'; token: string; share?: boolean }
  | { phase: 'active' }
  | { phase: 'deleted'; deadline: Date }
  | {
      phase: 'purging';
      deadline: Date;
      token: string;
      leaseUntil: Date;
      action?: WorkspacePurgeAction;
    };

type StoredFolder = {
  path: string;
  metadata?: WorkspaceFolder;
  references: (WorkspaceProject & { state: ReferenceState })[];
};

function unpack(registry: WorkspaceRegistry | null): WorkspaceClaim[] {
  return registry?.folders
    ? registry.folders.flatMap(({ path, metadata, references }) =>
        references.map<WorkspaceClaim>(({ state, ...project }) => {
          if (state.phase === 'reserved') return { ...project, path, state };
          if (!metadata) throw new Error('Workspace reference lacks folder metadata');
          return { ...project, path, state: { ...metadata, ...state } };
        }),
      )
    : (registry?.claims ?? []);
}

function pack(claims: WorkspaceClaim[]): StoredFolder[] {
  const folders = new Map<string, StoredFolder>();
  for (const { path, state, ...project } of claims) {
    let folder = folders.get(path);
    if (!folder) {
      folder = { path, references: [] };
      folders.set(path, folder);
    }
    if (state.phase === 'reserved') {
      folder.references.push({ ...project, state });
    } else {
      const { identity, origin, ...reference } = state;
      folder.metadata ??= { identity, origin };
      folder.references.push({ ...project, state: reference });
    }
  }
  return [...folders.values()];
}

function sameIdentity(a: WorkspaceFolder['identity'], b: WorkspaceFolder['identity']): boolean {
  return (
    a.device === b.device && a.inode === b.inode && (a.birth === undefined || a.birth === b.birth)
  );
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
    shared = false,
  ): Promise<boolean> {
    const db = collection();
    for (let attempt = 0; attempt < 16; attempt++) {
      const current = await db.findOne({ _id: root });
      const claims = mutate(unpack(current));
      if (!claims) {
        return false;
      }
      const normalized = shared || current?.folders !== undefined;
      const records = normalized ? { folders: pack(claims) } : { claims };
      if (!current) {
        try {
          await db.insertOne({ _id: root, revision: 1, ...records });
          return true;
        } catch (error) {
          if (!duplicate(error)) {
            throw error;
          }
        }
      } else {
        const result = await db.updateOne(
          { _id: root, revision: current.revision },
          {
            $set: records,
            ...(normalized ? { $unset: { claims: '' } } : {}),
            $inc: { revision: 1 },
          },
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
      return find(unpack(current), project) ?? null;
    },

    async listSelectableWorkspacePaths(root: string, paths: string[]): Promise<boolean[]> {
      const current = await collection().findOne({ _id: root });
      const claims = unpack(current);
      return paths.map(
        (path) =>
          !claims.some(
            (claim) =>
              overlaps(claim.path, path) &&
              (claim.path !== path ||
                (claim.state.phase === 'reserved' && !claim.state.share) ||
                (claim.state.phase === 'purging' && claim.state.action !== 'detach')),
          ),
      );
    },

    reserveProjectWorkspace(
      root: string,
      project: WorkspaceProject,
      path: string,
      token: string,
      share = false,
    ): Promise<boolean> {
      return change(
        root,
        (claims) => {
          if (
            find(claims, project) ||
            claims.some(
              (claim) =>
                overlaps(claim.path, path) &&
                (claim.path !== path ||
                  !share ||
                  (claim.state.phase === 'reserved' && !claim.state.share) ||
                  (claim.state.phase === 'purging' && claim.state.action !== 'detach')),
            )
          ) {
            return null;
          }
          return [
            ...claims,
            { ...project, path, state: { phase: 'reserved', token, ...(share ? { share } : {}) } },
          ];
        },
        share,
      );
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
        const peer = claims.find(
          (item) => item.path === claim.path && item.state.phase !== 'reserved',
        );
        if (peer && peer.state.phase !== 'reserved') {
          if (!sameIdentity(peer.state.identity, folder.identity)) return null;
          return replace(claims, claim, {
            phase: 'active',
            identity: peer.state.identity,
            origin: peer.state.origin,
          });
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
      return unpack(current)
        .filter(({ state }) =>
          state.phase === 'deleted'
            ? state.deadline <= now
            : state.phase === 'purging' && state.deadline <= now && state.leaseUntil <= now,
        )
        .sort((a, b) => a.projectId.localeCompare(b.projectId))
        .slice(0, limit);
    },

    async beginProjectWorkspacePurge(
      root: string,
      project: WorkspaceProject,
      now: Date,
      leaseUntil: Date,
      token: string,
    ): Promise<WorkspacePurgeAction | false> {
      let action: WorkspacePurgeAction = 'detach';
      const acquired = await change(root, (claims) => {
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
        const peers = claims.filter((item) => item !== claim && item.path === claim.path);
        if (peers.some((item) => item.state.phase === 'reserved')) return null;
        const referenced = peers.some(
          ({ state }) => state.phase !== 'purging' || state.action !== 'detach',
        );
        action = state.origin === 'created' && !referenced ? 'remove' : 'detach';
        if (state.phase === 'purging') {
          action = state.action ?? (state.origin === 'created' ? 'remove' : 'detach');
        }
        return replace(claims, claim, { ...state, phase: 'purging', token, leaseUntil, action });
      });
      return acquired ? action : false;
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
