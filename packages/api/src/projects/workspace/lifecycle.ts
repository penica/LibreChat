import { randomUUID } from 'node:crypto';
import type { ChatProjectMethods, ProjectWorkspaceMethods } from '@librechat/data-schemas';
import { workspaceRootKey } from './attachment';

type Storage = Pick<
  ChatProjectMethods,
  | 'getWorkspaceProjectLifecycle'
  | 'acquireProjectWorkspaceMutation'
  | 'releaseProjectWorkspaceMutation'
  | 'archiveWorkspaceChatProject'
  | 'restoreWorkspaceChatProject'
  | 'deleteChatProject'
> &
  Pick<
    ProjectWorkspaceMethods,
    'getProjectWorkspace' | 'scheduleProjectWorkspaceDeletion' | 'restoreProjectWorkspace'
  >;

type Actor = { id: string; tenantId?: string | null };
type Scope = { actor: Actor; projectId: string; root: string };
type Codes = 'PROJECT_NOT_FOUND' | 'CONFLICT' | 'EXPIRED';
type Result<T> = { ok: true; value: T } | { ok: false; code: Codes };

type Removal = { deletedCount: number; modifiedCount: number; restoreUntil?: Date };

const day = 24 * 60 * 60 * 1000;

export function createWorkspaceLifecycle(storage: Storage) {
  async function locked<T>(
    { actor, projectId, root }: Scope,
    run: (context: {
      key: string;
      token: string;
      tenantId: string | null;
      deadline: Date | null;
    }) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    if (!actor.id) {
      return { ok: false, code: 'PROJECT_NOT_FOUND' };
    }
    const tenantId = actor.tenantId || null;
    const row = await storage.getWorkspaceProjectLifecycle(actor.id, projectId);
    if (!row || row.tenantId !== tenantId) {
      return { ok: false, code: 'PROJECT_NOT_FOUND' };
    }

    const token = randomUUID();
    if (!(await storage.acquireProjectWorkspaceMutation(actor.id, projectId, token))) {
      return { ok: false, code: 'CONFLICT' };
    }
    try {
      const current = await storage.getWorkspaceProjectLifecycle(actor.id, projectId);
      if (!current || current.tenantId !== tenantId) {
        return { ok: false, code: 'PROJECT_NOT_FOUND' };
      }
      const key = workspaceRootKey(root);
      if (current.rootKey && current.rootKey !== key) {
        return { ok: false, code: 'CONFLICT' };
      }
      return await run({
        key,
        token,
        tenantId,
        deadline: current.deadline,
      });
    } finally {
      await storage.releaseProjectWorkspaceMutation(actor.id, projectId, token);
    }
  }

  return {
    remove(scope: Scope, retentionDays: number, now: Date = new Date()): Promise<Result<Removal>> {
      return locked<Removal>(scope, async ({ key, token, tenantId, deadline }) => {
        const { actor, projectId } = scope;
        const project = { projectId, tenantId };
        const claim = await storage.getProjectWorkspace(key, project);
        if (!claim && !deadline) {
          const result = await storage.deleteChatProject(actor.id, projectId, {
            workspaceToken: token,
          });
          return result.deletedCount
            ? { ok: true, value: result }
            : { ok: false, code: 'PROJECT_NOT_FOUND' };
        }
        if (!claim || claim.state.phase === 'reserved' || claim.state.phase === 'purging') {
          return { ok: false, code: 'CONFLICT' };
        }

        const restoreUntil = deadline ?? new Date(now.getTime() + retentionDays * day);
        // Hide first, so a failed registry write cannot leave the project accessible.
        if (
          !deadline &&
          !(await storage.archiveWorkspaceChatProject(actor.id, projectId, token, restoreUntil))
        ) {
          return { ok: false, code: 'CONFLICT' };
        }
        if (
          claim.state.phase === 'active' &&
          !(await storage.scheduleProjectWorkspaceDeletion(key, project, restoreUntil))
        ) {
          return { ok: false, code: 'CONFLICT' };
        }
        return { ok: true, value: { deletedCount: 1, modifiedCount: 0, restoreUntil } };
      });
    },

    restore(scope: Scope, now: Date = new Date()): Promise<Result<{ restored: true }>> {
      return locked<{ restored: true }>(scope, async ({ key, token, tenantId, deadline }) => {
        if (!deadline) {
          return { ok: false, code: 'PROJECT_NOT_FOUND' };
        }
        if (deadline <= now) {
          return { ok: false, code: 'EXPIRED' };
        }

        const { actor, projectId } = scope;
        const project = { projectId, tenantId };
        const claim = await storage.getProjectWorkspace(key, project);
        if (!claim || (claim.state.phase !== 'active' && claim.state.phase !== 'deleted')) {
          return { ok: false, code: 'CONFLICT' };
        }
        // Cancel purge before exposing the project. A retry accepts an already active claim.
        if (
          claim.state.phase === 'deleted' &&
          !(await storage.restoreProjectWorkspace(key, project, now))
        ) {
          return { ok: false, code: 'CONFLICT' };
        }
        if (!(await storage.restoreWorkspaceChatProject(actor.id, projectId, token, now))) {
          return { ok: false, code: 'CONFLICT' };
        }
        return { ok: true, value: { restored: true } };
      });
    },
  };
}
