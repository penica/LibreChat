import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProjectWorkspaceToolset } from './tools';

const scope = {
  user: 'alice',
  tenantId: 'tenant-a',
  projectId: 'project',
  conversationId: 'conversation',
  limits: { bytes: 32, entries: 4 },
  deletionReviewTtlMs: 60_000,
};

function storage(identity: { device: string; inode: string }) {
  return {
    canUseProjects: jest.fn().mockResolvedValue(true),
    saveWorkspaceDeletionReview: jest.fn().mockResolvedValue(undefined),
    saveTemporaryWorkspaceItem: jest.fn().mockResolvedValue(undefined),
    getTemporaryWorkspaceItem: jest.fn().mockResolvedValue(null),
    forgetTemporaryWorkspaceItem: jest.fn().mockResolvedValue(undefined),
    getWorkspaceProjectAccess: jest.fn().mockResolvedValue('owner'),
    getConvo: jest.fn().mockResolvedValue({
      user: scope.user,
      tenantId: scope.tenantId,
      chatProjectId: scope.projectId,
    }),
    getProjectWorkspace: jest.fn().mockResolvedValue({
      path: 'docs',
      state: { phase: 'active', identity, origin: 'created' },
    }),
  };
}

const linux = process.platform === 'linux' ? describe : describe.skip;

linux('project workspace tools', () => {
  let root: string;
  let identity: { device: string; inode: string };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'librechat-project-tools-'));
    await mkdir(join(root, 'docs'));
    const info = await stat(join(root, 'docs'), { bigint: true });
    identity = { device: String(info.dev), inode: String(info.ino) };
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it('advertises only directly callable tools and operates on the live folder', async () => {
    const tools = await createProjectWorkspaceToolset({ ...scope, root }, storage(identity));
    expect(tools).not.toBeNull();
    if (!tools) throw new Error('Workspace tools unavailable');
    const registry = new Map(tools.definitions.map((def) => [def.name, def]));
    expect(tools.definitions.every((def) => def.allowed_callers?.join(',') === 'direct')).toBe(
      true,
    );
    expect(tools.load(['project_workspace_write'], new Map())).toEqual([]);
    const [mkdirTool] = tools.load(['project_workspace_mkdir'], registry);
    await expect(mkdirTool.invoke({ path: 'draft' })).resolves.toBe('{"created":true}');
    const [write] = tools.load(['project_workspace_write'], registry);
    await expect(write.invoke({ path: 'notes', content: 'hello', mode: 'create' })).resolves.toBe(
      '{"bytes":5}',
    );
    await expect(readFile(join(root, 'docs/notes'), 'utf8')).resolves.toBe('hello');
    await writeFile(join(root, 'docs/notes'), 'updated on server');
    const [read] = tools.load(['project_workspace_read'], registry);
    await expect(read.invoke({ path: 'notes' })).resolves.toBe('updated on server');
  });

  it('records a deletion request without deleting the requested file', async () => {
    await writeFile(join(root, 'docs/notes'), 'keep until approval');
    const db = storage(identity);
    const tools = await createProjectWorkspaceToolset({ ...scope, root }, db);
    if (!tools) throw new Error('Workspace tools unavailable');
    const registry = new Map(tools.definitions.map((def) => [def.name, def]));
    const [request] = tools.load(['project_workspace_request_delete'], registry);
    await expect(request.invoke({ path: 'notes' })).resolves.toMatch('Deletion has not run');
    expect(db.saveWorkspaceDeletionReview).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: scope.projectId,
        path: 'notes',
        digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    await expect(readFile(join(root, 'docs/notes'), 'utf8')).resolves.toBe('keep until approval');
  });

  it('only lets the creating chat clean up explicitly owned temporary items', async () => {
    const db = storage(identity);
    const tracked = new Map<string, { identity: string; kind: 'file' | 'directory' }>();
    db.saveTemporaryWorkspaceItem.mockImplementation(async (owner, path, item) => {
      tracked.set(`${owner.conversationId}:${path}`, item);
    });
    db.getTemporaryWorkspaceItem.mockImplementation(async (owner, path) => {
      return tracked.get(`${owner.conversationId}:${path}`) ?? null;
    });
    db.forgetTemporaryWorkspaceItem.mockImplementation(async (owner, path) => {
      tracked.delete(`${owner.conversationId}:${path}`);
    });

    const first = await createProjectWorkspaceToolset({ ...scope, root }, db);
    const second = await createProjectWorkspaceToolset(
      { ...scope, root, conversationId: 'other-chat' },
      db,
    );
    if (!first || !second) throw new Error('Workspace tools unavailable');
    const registry = new Map(first.definitions.map((def) => [def.name, def]));
    const otherRegistry = new Map(second.definitions.map((def) => [def.name, def]));
    const [create] = first.load(['project_workspace_mkdir'], registry);
    const [write] = first.load(['project_workspace_write'], registry);
    const [remove] = first.load(['project_workspace_delete_temporary'], registry);
    const [other] = second.load(['project_workspace_delete_temporary'], otherRegistry);
    await expect(create.invoke({ path: 'scratch', space: 'temporary' })).resolves.toBe(
      '{"created":true}',
    );
    await expect(
      write.invoke({
        path: 'scratch/notes',
        content: 'temporary',
        mode: 'create',
        space: 'temporary',
      }),
    ).resolves.toBe('{"bytes":9}');
    await expect(
      write.invoke({
        path: 'scratch/notes',
        content: 'updated',
        mode: 'replace',
        space: 'temporary',
      }),
    ).resolves.toBe('{"bytes":7}');
    await writeFile(join(root, 'docs/notes'), 'ordinary');
    await expect(other.invoke({ path: 'scratch/notes' })).resolves.toBe('NOT_FOUND');
    await expect(remove.invoke({ path: 'notes' })).resolves.toBe('NOT_FOUND');
    await expect(remove.invoke({ path: 'scratch' })).resolves.toBe('TOO_LARGE');
    await expect(remove.invoke({ path: 'scratch/notes' })).resolves.toBe('{"removed":true}');
    await expect(remove.invoke({ path: 'scratch' })).resolves.toBe('{"removed":true}');
    await expect(readFile(join(root, 'docs/notes'), 'utf8')).resolves.toBe('ordinary');
  });

  it('lets a collaborator write while the grant is current and rejects later calls after revocation', async () => {
    const db = storage(identity);
    db.getWorkspaceProjectAccess.mockResolvedValue('collaborator');
    const tools = await createProjectWorkspaceToolset({ ...scope, root }, db);
    if (!tools) throw new Error('Workspace tools unavailable');
    const registry = new Map(tools.definitions.map((def) => [def.name, def]));
    const [write] = tools.load(['project_workspace_write'], registry);
    await expect(write.invoke({ path: 'notes', content: 'shared', mode: 'create' })).resolves.toBe(
      '{"bytes":6}',
    );
    db.getWorkspaceProjectAccess.mockResolvedValue(null);
    await expect(
      write.invoke({ path: 'notes', content: 'revoked', mode: 'replace' }),
    ).resolves.toBe('Project workspace unavailable.');
    await expect(readFile(join(root, 'docs/notes'), 'utf8')).resolves.toBe('shared');
  });

  it('refuses tool calls after project membership or project permission changes', async () => {
    const db = storage(identity);
    const tools = await createProjectWorkspaceToolset({ ...scope, root }, db);
    if (!tools) throw new Error('Workspace tools unavailable');
    const registry = new Map(tools.definitions.map((def) => [def.name, def]));
    const [write] = tools.load(['project_workspace_write'], registry);
    const input = { path: 'notes', content: 'hello', mode: 'create' };
    db.getConvo.mockResolvedValueOnce({ user: scope.user, tenantId: scope.tenantId });
    await expect(write.invoke(input)).resolves.toBe('Project workspace unavailable.');
    db.canUseProjects.mockResolvedValue(false);
    await expect(write.invoke(input)).resolves.toBe('Project workspace unavailable.');
    await expect(readFile(join(root, 'docs/notes'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not advertise tools for unattached, archived or foreign projects', async () => {
    const db = storage(identity);
    db.getProjectWorkspace.mockResolvedValueOnce(null);
    await expect(createProjectWorkspaceToolset({ ...scope, root }, db)).resolves.toBeNull();
    db.getWorkspaceProjectAccess.mockResolvedValueOnce(null);
    await expect(createProjectWorkspaceToolset({ ...scope, root }, db)).resolves.toBeNull();
    db.getWorkspaceProjectAccess.mockResolvedValueOnce(null);
    await expect(createProjectWorkspaceToolset({ ...scope, root }, db)).resolves.toBeNull();
  });
});
