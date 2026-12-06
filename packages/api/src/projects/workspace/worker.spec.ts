import { createWorkspaceCleanup } from './worker';

const now = new Date('2026-03-01T00:00:00Z');
const deadline = new Date('2026-02-01T00:00:00Z');
const config = { root: '/workspaces', batchSize: 5, leaseMs: 60_000, intervalMs: 1000 };
const project = { projectId: 'project', tenantId: 'tenant' };
const info = { origin: 'created' as const, identity: { device: '1', inode: '7', birth: '19' } };
const claim = { ...project, path: 'docs', state: { phase: 'deleted', deadline, ...info } };

function setup() {
  const storage = {
    listExpiredWorkspaceProjects: jest.fn().mockResolvedValue([]),
    getProjectWorkspace: jest.fn().mockResolvedValue(null),
    scheduleProjectWorkspaceDeletion: jest.fn().mockResolvedValue(true),
    listDueProjectWorkspaces: jest.fn().mockResolvedValue([claim]),
    beginProjectWorkspacePurge: jest.fn().mockResolvedValue('remove'),
    canPurgeWorkspaceProject: jest.fn().mockResolvedValue(true),
    finalizeExpiredWorkspaceProject: jest.fn().mockResolvedValue(true),
    finishProjectWorkspacePurge: jest.fn().mockResolvedValue(true),
  };
  const error = jest.fn();
  const purge = jest.fn().mockResolvedValue('removed');
  return { storage, error, purge, worker: createWorkspaceCleanup(config, storage, error, purge) };
}

describe('workspace cleanup worker', () => {
  it('only removes a claimed workspace and releases the path after project finalization', async () => {
    const { storage, worker, purge } = setup();
    await worker.run(now);
    expect(storage.listDueProjectWorkspaces).toHaveBeenCalledWith(
      expect.any(String),
      now,
      config.batchSize,
    );
    const token = storage.beginProjectWorkspacePurge.mock.calls[0][4];
    expect(purge).toHaveBeenCalledWith({ ...project, root: config.root, path: 'docs', ...info });
    expect(storage.finalizeExpiredWorkspaceProject).toHaveBeenCalledWith(
      project.projectId,
      project.tenantId,
      deadline,
    );
    expect(storage.finishProjectWorkspacePurge).toHaveBeenCalledWith(
      expect.any(String),
      project,
      token,
    );
    expect(storage.finalizeExpiredWorkspaceProject.mock.invocationCallOrder[0]).toBeLessThan(
      storage.finishProjectWorkspacePurge.mock.invocationCallOrder[0],
    );
  });

  it('expires a nonlast reference without touching shared files', async () => {
    const { storage, worker, purge } = setup();
    storage.beginProjectWorkspacePurge.mockResolvedValueOnce('detach');
    await worker.run(now);
    expect(purge).not.toHaveBeenCalled();
    expect(storage.finalizeExpiredWorkspaceProject).toHaveBeenCalled();
    expect(storage.finishProjectWorkspacePurge).toHaveBeenCalled();
  });

  it('reconciles an archived project whose registry write was interrupted', async () => {
    const { storage, worker } = setup();
    storage.listExpiredWorkspaceProjects.mockResolvedValue([{ ...project, deadline }]);
    storage.getProjectWorkspace.mockResolvedValue({
      ...claim,
      state: { phase: 'active', ...info },
    });
    await worker.run(now);
    expect(storage.scheduleProjectWorkspaceDeletion).toHaveBeenCalledWith(
      expect.any(String),
      project,
      deadline,
    );
    expect(storage.scheduleProjectWorkspaceDeletion.mock.invocationCallOrder[0]).toBeLessThan(
      storage.listDueProjectWorkspaces.mock.invocationCallOrder[0],
    );
  });

  it.each(['retry', 'replaced'])('keeps the path reserved for a %s outcome', async (outcome) => {
    const { storage, worker, purge, error } = setup();
    purge.mockResolvedValue(outcome);
    await worker.run(now);
    expect(storage.finalizeExpiredWorkspaceProject).not.toHaveBeenCalled();
    expect(storage.finishProjectWorkspacePurge).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('does not purge if a different replica owns the lease or project state conflicts', async () => {
    const { storage, worker, purge } = setup();
    storage.beginProjectWorkspacePurge.mockResolvedValueOnce(false);
    await worker.run(now);
    storage.canPurgeWorkspaceProject.mockResolvedValueOnce(false);
    await worker.run(now);
    expect(purge).not.toHaveBeenCalled();
  });

  it('leaves the claim available for retry when finalization fails', async () => {
    const { storage, worker } = setup();
    storage.finalizeExpiredWorkspaceProject.mockResolvedValue(false);
    await worker.run(now);
    expect(storage.finishProjectWorkspacePurge).not.toHaveBeenCalled();
  });
});
