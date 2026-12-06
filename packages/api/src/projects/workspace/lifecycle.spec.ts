import { createWorkspaceLifecycle } from './lifecycle';

const now = new Date('2026-01-01');
const deadline = new Date('2026-01-31');
const scope = { actor: { id: 'alice', tenantId: 'tenant-a' }, projectId: 'project', root: '/data' };
const active = {
  projectId: scope.projectId,
  tenantId: scope.actor.tenantId,
  path: 'docs',
  state: { phase: 'active', origin: 'created', identity: { device: '1', inode: '7' } },
};

function storage() {
  return {
    getWorkspaceProjectLifecycle: jest
      .fn()
      .mockResolvedValue({ tenantId: scope.actor.tenantId, deadline: null }),
    acquireProjectWorkspaceMutation: jest.fn().mockResolvedValue(true),
    releaseProjectWorkspaceMutation: jest.fn().mockResolvedValue(undefined),
    archiveWorkspaceChatProject: jest.fn().mockResolvedValue(true),
    restoreWorkspaceChatProject: jest.fn().mockResolvedValue(true),
    deleteChatProject: jest.fn().mockResolvedValue({ deletedCount: 1, modifiedCount: 0 }),
    getProjectWorkspace: jest.fn().mockResolvedValue(active),
    scheduleProjectWorkspaceDeletion: jest.fn().mockResolvedValue(true),
    restoreProjectWorkspace: jest.fn().mockResolvedValue(true),
  };
}

describe('project workspace lifecycle', () => {
  it('hides the project before scheduling its workspace deletion', async () => {
    const db = storage();
    const lifecycle = createWorkspaceLifecycle(db);
    await expect(lifecycle.remove(scope, 30, now)).resolves.toMatchObject({
      ok: true,
      value: { restoreUntil: deadline },
    });
    expect(db.archiveWorkspaceChatProject.mock.invocationCallOrder[0]).toBeLessThan(
      db.scheduleProjectWorkspaceDeletion.mock.invocationCallOrder[0],
    );
    expect(db.deleteChatProject).not.toHaveBeenCalled();
  });

  it('retries interrupted scheduling without extending the original deadline', async () => {
    const db = storage();
    db.getWorkspaceProjectLifecycle.mockResolvedValue({
      tenantId: scope.actor.tenantId,
      deadline,
    });
    const lifecycle = createWorkspaceLifecycle(db);
    await expect(lifecycle.remove(scope, 30, new Date('2026-01-02'))).resolves.toMatchObject({
      ok: true,
      value: { restoreUntil: deadline },
    });
    expect(db.archiveWorkspaceChatProject).not.toHaveBeenCalled();
    expect(db.scheduleProjectWorkspaceDeletion).toHaveBeenCalledWith(
      expect.any(String),
      { tenantId: scope.actor.tenantId, projectId: scope.projectId },
      deadline,
    );
  });

  it('does not delete a project when its bound root differs from current settings', async () => {
    const db = storage();
    db.getWorkspaceProjectLifecycle.mockResolvedValue({
      tenantId: scope.actor.tenantId,
      deadline: null,
      rootKey: 'previous-workspace-root',
    });
    const lifecycle = createWorkspaceLifecycle(db);
    await expect(lifecycle.remove(scope, 30, now)).resolves.toEqual({
      ok: false,
      code: 'CONFLICT',
    });
    expect(db.deleteChatProject).not.toHaveBeenCalled();
    expect(db.archiveWorkspaceChatProject).not.toHaveBeenCalled();
  });

  it('keeps unattached project deletion under the same lock', async () => {
    const db = storage();
    db.getProjectWorkspace.mockResolvedValue(null);
    const lifecycle = createWorkspaceLifecycle(db);
    await expect(lifecycle.remove(scope, 30, now)).resolves.toMatchObject({ ok: true });
    const token = db.acquireProjectWorkspaceMutation.mock.calls[0][2];
    expect(db.deleteChatProject).toHaveBeenCalledWith(scope.actor.id, scope.projectId, {
      workspaceToken: token,
    });
    expect(db.releaseProjectWorkspaceMutation).toHaveBeenCalledWith(
      scope.actor.id,
      scope.projectId,
      token,
    );
  });

  it('cancels the workspace purge before exposing a restored project', async () => {
    const db = storage();
    db.getWorkspaceProjectLifecycle.mockResolvedValue({
      tenantId: scope.actor.tenantId,
      deadline,
    });
    db.getProjectWorkspace.mockResolvedValue({
      ...active,
      state: { ...active.state, phase: 'deleted', deadline },
    });
    const lifecycle = createWorkspaceLifecycle(db);
    await expect(lifecycle.restore(scope, now)).resolves.toEqual({
      ok: true,
      value: { restored: true },
    });
    expect(db.restoreProjectWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      db.restoreWorkspaceChatProject.mock.invocationCallOrder[0],
    );
  });

  it('does not acquire a lock across tenant boundaries', async () => {
    const db = storage();
    db.getWorkspaceProjectLifecycle.mockResolvedValue({ tenantId: 'tenant-b', deadline });
    await expect(createWorkspaceLifecycle(db).restore(scope, now)).resolves.toEqual({
      ok: false,
      code: 'PROJECT_NOT_FOUND',
    });
    expect(db.acquireProjectWorkspaceMutation).not.toHaveBeenCalled();
  });

  it('rejects restore after the retention deadline', async () => {
    const db = storage();
    db.getWorkspaceProjectLifecycle.mockResolvedValue({
      tenantId: scope.actor.tenantId,
      deadline,
    });
    await expect(createWorkspaceLifecycle(db).restore(scope, deadline)).resolves.toEqual({
      ok: false,
      code: 'EXPIRED',
    });
    expect(db.restoreProjectWorkspace).not.toHaveBeenCalled();
    expect(db.releaseProjectWorkspaceMutation).toHaveBeenCalledTimes(1);
  });
});
