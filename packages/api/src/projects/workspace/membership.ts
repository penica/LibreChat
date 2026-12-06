import type {
  ChatProjectMethods,
  ProjectWorkspaceMethods,
  UserMethods,
} from '@librechat/data-schemas';
import { workspaceRootKey } from './attachment';

type Storage = Pick<
  ChatProjectMethods,
  | 'getWorkspaceProjectAccess'
  | 'listWorkspaceCollaboratorIds'
  | 'addWorkspaceCollaborator'
  | 'removeWorkspaceCollaborator'
  | 'listSharedWorkspaceProjects'
> &
  Pick<ProjectWorkspaceMethods, 'getProjectWorkspace'> &
  Pick<UserMethods, 'findUser' | 'findUsers'>;

type Scope = { actor: string; tenantId: string | null; projectId: string; root: string };

export function createWorkspaceMembership(storage: Storage) {
  async function owns(scope: Scope) {
    const { actor, tenantId, projectId, root } = scope;
    if ((await storage.getWorkspaceProjectAccess(actor, tenantId, projectId)) !== 'owner') {
      return false;
    }
    const claim = await storage.getProjectWorkspace(workspaceRootKey(root), {
      projectId,
      tenantId,
    });
    return claim?.state.phase === 'active';
  }

  return {
    async list(scope: Scope): Promise<{ id: string; name?: string; email?: string }[] | null> {
      if (!(await owns(scope))) return null;
      const ids = await storage.listWorkspaceCollaboratorIds(
        scope.actor,
        scope.tenantId,
        scope.projectId,
      );
      if (!ids) return null;
      if (!ids.length) return [];
      const people = await storage.findUsers(
        { _id: { $in: ids }, tenantId: scope.tenantId },
        '_id name email',
      );
      const names = new Map(people.map(({ _id, name, email }) => [String(_id), { name, email }]));
      return ids.map((id) => ({ id, ...names.get(id) }));
    },

    async add(scope: Scope, email: string, limit: number): Promise<boolean | null> {
      if (!(await owns(scope))) return null;
      const member = await storage.findUser(
        { email, tenantId: scope.tenantId },
        '_id name email tenantId',
      );
      if (!member?._id || (member.tenantId || null) !== scope.tenantId) return false;
      const id = String(member._id);
      return storage.addWorkspaceCollaborator(
        scope.actor,
        scope.tenantId,
        scope.projectId,
        id,
        limit,
      );
    },

    async remove(scope: Scope, id: string): Promise<boolean | null> {
      if (!(await owns(scope))) return null;
      return storage.removeWorkspaceCollaborator(scope.actor, scope.tenantId, scope.projectId, id);
    },

    shared(
      user: string,
      tenantId: string | null,
      cursor?: string,
    ): ReturnType<ChatProjectMethods['listSharedWorkspaceProjects']> {
      return storage.listSharedWorkspaceProjects(user, tenantId, cursor);
    },
  };
}
