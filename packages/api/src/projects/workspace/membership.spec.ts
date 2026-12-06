import { createWorkspaceMembership } from './membership';

const scope = { actor: 'owner', tenantId: 'tenant', projectId: 'project', root: '/workspaces' };

function setup() {
  const storage = {
    getWorkspaceProjectAccess: jest.fn().mockResolvedValue('owner'),
    getProjectWorkspace: jest.fn().mockResolvedValue({ state: { phase: 'active' } }),
    listWorkspaceCollaboratorIds: jest.fn().mockResolvedValue(['collaborator']),
    addWorkspaceCollaborator: jest.fn().mockResolvedValue(true),
    removeWorkspaceCollaborator: jest.fn().mockResolvedValue(true),
    listSharedWorkspaceProjects: jest.fn().mockResolvedValue({ projects: [], nextCursor: null }),
    findUser: jest.fn().mockResolvedValue({ _id: 'collaborator', tenantId: 'tenant' }),
    findUsers: jest
      .fn()
      .mockResolvedValue([
        { _id: 'collaborator', name: 'Researcher', email: 'researcher@example.test' },
      ]),
  };
  return { storage, membership: createWorkspaceMembership(storage) };
}

describe('workspace membership', () => {
  it('only lets the owner of an attached workspace list, add or revoke members', async () => {
    const { storage, membership } = setup();
    storage.getWorkspaceProjectAccess.mockResolvedValue('collaborator');
    await expect(membership.list(scope)).resolves.toBeNull();
    await expect(membership.add(scope, 'researcher@example.test', 20)).resolves.toBeNull();
    await expect(membership.remove(scope, 'collaborator')).resolves.toBeNull();
    expect(storage.findUser).not.toHaveBeenCalled();
    expect(storage.removeWorkspaceCollaborator).not.toHaveBeenCalled();
  });

  it('adds an existing user scoped to the same tenant and applies the configured limit', async () => {
    const { storage, membership } = setup();
    await expect(membership.add(scope, 'researcher@example.test', 20)).resolves.toBe(true);
    expect(storage.findUser).toHaveBeenCalledWith(
      { tenantId: 'tenant', email: 'researcher@example.test' },
      expect.any(String),
    );
    expect(storage.addWorkspaceCollaborator).toHaveBeenCalledWith(
      'owner',
      'tenant',
      'project',
      'collaborator',
      20,
    );
    storage.findUser.mockResolvedValueOnce({ _id: 'other', tenantId: 'foreign' });
    await expect(membership.add(scope, 'other@example.test', 20)).resolves.toBe(false);
    expect(storage.addWorkspaceCollaborator).toHaveBeenCalledTimes(1);
  });

  it('lists safe member labels without returning full user records', async () => {
    const { storage, membership } = setup();
    await expect(membership.list(scope)).resolves.toEqual([
      { id: 'collaborator', name: 'Researcher', email: 'researcher@example.test' },
    ]);
    expect(storage.findUsers).toHaveBeenCalledWith(
      { _id: { $in: ['collaborator'] }, tenantId: 'tenant' },
      '_id name email',
    );
  });
});
