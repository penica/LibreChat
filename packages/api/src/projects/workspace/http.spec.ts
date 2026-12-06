import { createWorkspaceHandlers } from './http';

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn() },
  isValidObjectIdString: (id: string) => /^[0-9a-f]{24}$/.test(id),
}));

const projectId = '123456789012345678901234';
const config = {
  projects: { workspace: { root: '/server/private/workspaces', retentionDays: 30 } },
};

function setup() {
  const storage = {
    getChatProject: jest.fn(),
    getWorkspaceProjectAccess: jest.fn(),
    listWorkspaceCollaboratorIds: jest.fn(),
    listSharedWorkspaceProjects: jest.fn(),
    addWorkspaceCollaborator: jest.fn(),
    removeWorkspaceCollaborator: jest.fn(),
    findUser: jest.fn(),
    findUsers: jest.fn(),
    getConvo: jest.fn(),
    saveWorkspaceDeletionReview: jest.fn(),
    listWorkspaceDeletionReviews: jest.fn(),
    consumeWorkspaceDeletionReview: jest.fn(),
    getWorkspaceProjectLifecycle: jest.fn(),
    listRecoverableWorkspaceProjects: jest.fn(),
    archiveWorkspaceChatProject: jest.fn(),
    restoreWorkspaceChatProject: jest.fn(),
    deleteChatProject: jest.fn(),
    scheduleProjectWorkspaceDeletion: jest.fn(),
    restoreProjectWorkspace: jest.fn(),
    getProjectWorkspace: jest.fn(),
    bindProjectWorkspaceRoot: jest.fn().mockResolvedValue(true),
    acquireProjectWorkspaceMutation: jest.fn(),
    releaseProjectWorkspaceMutation: jest.fn(),
    reserveProjectWorkspace: jest.fn(),
    listSelectableWorkspacePaths: jest.fn(),
    activateProjectWorkspace: jest.fn(),
    releaseProjectWorkspaceReservation: jest.fn(),
  };
  const fallback = jest.fn();
  const handlers = createWorkspaceHandlers(storage, fallback);
  const response = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const req = {
    params: { projectId },
    user: { id: 'alice', tenantId: 'tenant-a' },
    config,
    body: {},
    query: {},
  };
  return {
    handlers,
    storage,
    fallback,
    response,
    req: req as unknown as Parameters<typeof handlers.get>[0],
    res: response as unknown as Parameters<typeof handlers.get>[1],
  };
}

describe('workspace HTTP responses', () => {
  it('lists only recoverable projects for the current authenticated scope', async () => {
    const { handlers, storage, response, req, res } = setup();
    storage.listRecoverableWorkspaceProjects.mockResolvedValue({ projects: [], nextCursor: null });
    await handlers.listDeleted(req, res);
    expect(storage.listRecoverableWorkspaceProjects).toHaveBeenCalledWith(
      'alice',
      'tenant-a',
      expect.any(Date),
      undefined,
    );
    expect(response.json).toHaveBeenCalledWith({ projects: [], nextCursor: null });
  });

  it('sends only relative folder information for an authorized owner', async () => {
    const { handlers, storage, response, req, res } = setup();
    storage.getChatProject.mockResolvedValue({ user: 'alice', tenantId: 'tenant-a' });
    storage.getProjectWorkspace.mockResolvedValue({
      path: 'docs',
      state: { phase: 'active', origin: 'linked', identity: { device: '1', inode: '7' } },
    });
    await handlers.get(req, res);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ workspace: { path: 'docs', origin: 'linked' } });
  });

  it('rejects invalid requests without reaching storage', async () => {
    const { handlers, storage, response, req, res } = setup();
    await handlers.attach(req, res);
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'PROJECT_WORKSPACE_INVALID_PATH' }),
    );
    expect(storage.getChatProject).not.toHaveBeenCalled();
  });

  it('hides workspace lookup details when the project is in another tenant', async () => {
    const { handlers, storage, response, req, res } = setup();
    storage.getChatProject.mockResolvedValue({ user: 'alice', tenantId: 'tenant-b' });
    await handlers.get(req, res);
    expect(response.status).toHaveBeenCalledWith(404);
    expect(storage.getProjectWorkspace).not.toHaveBeenCalled();
  });

  it('keeps ordinary deletion working when workspace configuration is absent', async () => {
    const { handlers, fallback, req, res } = setup();
    delete req.config;
    await handlers.remove(req, res);
    expect(fallback).toHaveBeenCalledWith(req, res);
  });

  it('does not disclose filesystem details in an unexpected error', async () => {
    const { handlers, storage, response, req, res } = setup();
    storage.getChatProject.mockRejectedValue(new Error('/server/private/workspaces'));
    await handlers.get(req, res);
    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({
      error: 'Project workspace unavailable',
      code: 'PROJECT_WORKSPACE_UNAVAILABLE',
    });
  });
});
