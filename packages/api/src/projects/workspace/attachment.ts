import { randomUUID, createHash } from 'node:crypto';
import { isAbsolute, parse, resolve } from 'node:path';
import type { ChatProjectMethods, ProjectWorkspaceMethods } from '@librechat/data-schemas';
import type { TWorkspaceAttachIntent } from 'librechat-data-provider';
import type { WorkspaceIdentity } from './directory';
import { withWorkspace } from './directory';
import { workspaceSegments } from './paths';

type Storage = Pick<
  ProjectWorkspaceMethods,
  | 'getProjectWorkspace'
  | 'reserveProjectWorkspace'
  | 'activateProjectWorkspace'
  | 'releaseProjectWorkspaceReservation'
> &
  Pick<
    ChatProjectMethods,
    | 'getChatProject'
    | 'acquireProjectWorkspaceMutation'
    | 'releaseProjectWorkspaceMutation'
    | 'bindProjectWorkspaceRoot'
    | 'getWorkspaceProjectLifecycle'
  >;

type Actor = { id: string; tenantId?: string | null };
type Folder = { path: string; origin: 'created' | 'linked' };
type Failure = {
  ok: false;
  code: 'DISABLED' | 'PROJECT_NOT_FOUND' | 'INVALID_PATH' | 'CONFLICT' | 'UNAVAILABLE';
};

type Result<T> = Failure | { ok: true; value: T };

export function workspaceRootKey(root: string): string {
  return createHash('sha256').update(resolve(root)).digest('hex');
}

export function workspaceSelection(path: string, identity: WorkspaceIdentity): string {
  return createHash('sha256')
    .update(JSON.stringify([path, identity.device, identity.inode, identity.birth]))
    .digest('hex');
}

export function createWorkspaceAttachments(storage: Storage) {
  async function owns(actor: Actor, projectId: string): Promise<boolean> {
    if (!actor.id) {
      return false;
    }
    const project = await storage.getChatProject(actor.id, projectId);
    return project?.user === actor.id && (project.tenantId || null) === (actor.tenantId || null);
  }

  return {
    async get(
      root: string | undefined,
      actor: Actor,
      projectId: string,
    ): Promise<Result<Folder | null>> {
      if (!root) {
        return { ok: false, code: 'DISABLED' };
      }
      if (!(await owns(actor, projectId))) {
        return { ok: false, code: 'PROJECT_NOT_FOUND' };
      }
      const claim = await storage.getProjectWorkspace(workspaceRootKey(root), {
        projectId,
        tenantId: actor.tenantId || null,
      });
      return {
        ok: true,
        value:
          claim?.state.phase === 'active' ? { path: claim.path, origin: claim.state.origin } : null,
      };
    },

    async attach(
      root: string | undefined,
      actor: Actor,
      projectId: string,
      path: string,
      intent?: TWorkspaceAttachIntent,
      selection?: string,
    ): Promise<Result<Folder>> {
      if (!root) {
        return { ok: false, code: 'DISABLED' };
      }
      if (!(await owns(actor, projectId))) {
        return { ok: false, code: 'PROJECT_NOT_FOUND' };
      }
      if (!isAbsolute(root) || resolve(root) === parse(root).root) {
        return { ok: false, code: 'UNAVAILABLE' };
      }
      if (!workspaceSegments(path)) {
        return { ok: false, code: 'INVALID_PATH' };
      }

      const key = workspaceRootKey(root);
      const project = { projectId, tenantId: actor.tenantId || null };
      const token = randomUUID();
      if (!(await storage.acquireProjectWorkspaceMutation(actor.id, projectId, token))) {
        return { ok: false, code: 'CONFLICT' };
      }

      try {
        const lifecycle = await storage.getWorkspaceProjectLifecycle(actor.id, projectId);
        if (!lifecycle || lifecycle.deadline || (lifecycle.rootKey && lifecycle.rootKey !== key)) {
          return { ok: false, code: 'CONFLICT' };
        }
        if (
          !(await storage.reserveProjectWorkspace(key, project, path, token, intent === 'link'))
        ) {
          return { ok: false, code: 'CONFLICT' };
        }

        if (!(await owns(actor, projectId))) {
          await storage.releaseProjectWorkspaceReservation(key, project, token);
          return { ok: false, code: 'PROJECT_NOT_FOUND' };
        }
        const opened = await withWorkspace(
          root,
          path,
          {
            create: intent !== 'link',
            exclusive: intent === 'create',
            confined: intent !== undefined,
          },
          async (_, data) => data,
        );
        if (!opened.ok) {
          await storage.releaseProjectWorkspaceReservation(key, project, token);
          if (opened.code === 'INVALID_PATH') return { ok: false, code: 'INVALID_PATH' };
          if (opened.code === 'EXISTS' || (intent === 'link' && selection)) {
            return { ok: false, code: 'CONFLICT' };
          }
          return { ok: false, code: 'UNAVAILABLE' };
        }

        if (selection && workspaceSelection(path, opened.value.identity) !== selection) {
          await storage.releaseProjectWorkspaceReservation(key, project, token);
          return { ok: false, code: 'CONFLICT' };
        }
        if (!(await storage.bindProjectWorkspaceRoot(actor.id, projectId, token, key))) {
          return { ok: false, code: 'CONFLICT' };
        }
        const origin = opened.value.created ? 'created' : 'linked';
        // Keep the reservation if activation throws: its write may have succeeded, and the
        // directory must not be made available to another project on an uncertain outcome.
        if (
          !(await storage.activateProjectWorkspace(key, project, token, {
            origin,
            identity: opened.value.identity,
          }))
        ) {
          await storage.releaseProjectWorkspaceReservation(key, project, token);
          return { ok: false, code: 'CONFLICT' };
        }
        return { ok: true, value: { path, origin } };
      } finally {
        await storage.releaseProjectWorkspaceMutation(actor.id, projectId, token);
      }
    },
  };
}
