import type {
  ChatProjectMethods,
  ProjectWorkspaceMethods,
  WorkspaceReviewMethods,
} from '@librechat/data-schemas';
import { workspaceRootKey } from './attachment';
import { withWorkspace } from './directory';
import { workspaceFiles } from './files';

type Scope = { user: string; tenantId: string | null; projectId: string };
type Settings = { root: string; maxToolEntries: number; maxToolFileBytes: number };
type Storage = WorkspaceReviewMethods &
  Pick<ChatProjectMethods, 'getWorkspaceProjectAccess'> &
  Pick<ProjectWorkspaceMethods, 'getProjectWorkspace'> & {
    getConvo: (
      user: string,
      id: string,
    ) => Promise<{ user?: string; tenantId?: string | null; chatProjectId?: string | null } | null>;
  };

export function createWorkspaceDeletionReviews(storage: Storage) {
  async function active(scope: Scope, key: string) {
    if (!(await storage.getWorkspaceProjectAccess(scope.user, scope.tenantId, scope.projectId))) {
      return null;
    }
    const claim = await storage.getProjectWorkspace(key, {
      projectId: scope.projectId,
      tenantId: scope.tenantId,
    });
    return claim?.state.phase === 'active'
      ? { path: claim.path, identity: claim.state.identity }
      : null;
  }

  return {
    async list(
      scope: Scope,
      settings: Settings,
      now: Date = new Date(),
    ): Promise<Awaited<ReturnType<WorkspaceReviewMethods['listWorkspaceDeletionReviews']>> | null> {
      const key = workspaceRootKey(settings.root);
      if (!(await active(scope, key))) return null;
      return storage.listWorkspaceDeletionReviews(scope, key, now, settings.maxToolEntries);
    },

    async decide(
      scope: Scope,
      settings: Settings,
      requestId: string,
      approved: boolean,
      now: Date = new Date(),
    ): Promise<'unavailable' | 'denied' | 'removed' | 'changed'> {
      const key = workspaceRootKey(settings.root);
      const claim = await active(scope, key);
      if (!claim) return 'unavailable' as const;
      const request = await storage.consumeWorkspaceDeletionReview(scope, key, requestId, now);
      if (!request) return 'unavailable' as const;
      if (!approved) return 'denied' as const;

      const conversation = await storage.getConvo(scope.user, request.conversationId);
      if (
        !conversation ||
        conversation.user !== scope.user ||
        (conversation.tenantId || null) !== scope.tenantId ||
        conversation.chatProjectId !== scope.projectId
      ) {
        return 'unavailable' as const;
      }

      const current = await active(scope, key);
      if (!current || current.path !== claim.path) return 'unavailable' as const;
      const result = await withWorkspace(
        settings.root,
        current.path,
        { expected: current.identity },
        (directory) =>
          workspaceFiles(directory, {
            bytes: settings.maxToolFileBytes,
            entries: settings.maxToolEntries,
          }).removeConfirmed(request.path, request.digest),
      );
      return result.ok && result.value.ok ? ('removed' as const) : ('changed' as const);
    },
  };
}
