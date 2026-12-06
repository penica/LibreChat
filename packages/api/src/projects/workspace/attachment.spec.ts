import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createWorkspaceAttachments } from './attachment';

const owner = { id: 'alice', tenantId: 'tenant-a' };
const projectId = 'project-a';
const project = { name: 'Docs', user: owner.id, conversationCount: 0, tenantId: owner.tenantId };

function storage() {
  return {
    getChatProject: jest.fn().mockResolvedValue(project),
    getWorkspaceProjectLifecycle: jest
      .fn()
      .mockResolvedValue({ tenantId: owner.tenantId, deadline: null }),
    bindProjectWorkspaceRoot: jest.fn().mockResolvedValue(true),
    acquireProjectWorkspaceMutation: jest.fn().mockResolvedValue(true),
    releaseProjectWorkspaceMutation: jest.fn().mockResolvedValue(undefined),
    getProjectWorkspace: jest.fn().mockResolvedValue(null),
    reserveProjectWorkspace: jest.fn().mockResolvedValue(true),
    activateProjectWorkspace: jest.fn().mockResolvedValue(true),
    releaseProjectWorkspaceReservation: jest.fn().mockResolvedValue(true),
  };
}

const linux = process.platform === 'linux' ? describe : describe.skip;

linux('project workspace attachment', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'librechat-attachment-'));
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it('refuses disabled, non-owner and cross-tenant access before reserving a folder', async () => {
    const db = storage();
    const attachments = createWorkspaceAttachments(db);
    await expect(attachments.attach(undefined, owner, projectId, 'docs')).resolves.toEqual({
      ok: false,
      code: 'DISABLED',
    });
    for (const actor of [
      { ...owner, tenantId: 'tenant-b' },
      { ...owner, id: 'bob' },
    ]) {
      await expect(attachments.attach(root, actor, projectId, 'docs')).resolves.toEqual({
        ok: false,
        code: 'PROJECT_NOT_FOUND',
      });
    }
    expect(db.reserveProjectWorkspace).not.toHaveBeenCalled();
  });

  it('does not reserve a folder if a competing project mutation won', async () => {
    const db = storage();
    db.acquireProjectWorkspaceMutation.mockResolvedValueOnce(false);
    const attachments = createWorkspaceAttachments(db);
    await expect(attachments.attach(root, owner, projectId, 'docs')).resolves.toEqual({
      ok: false,
      code: 'CONFLICT',
    });
    expect(db.reserveProjectWorkspace).not.toHaveBeenCalled();
    expect(db.releaseProjectWorkspaceMutation).not.toHaveBeenCalled();
  });

  it('does not attach to a different root when a workspace is already bound', async () => {
    const db = storage();
    db.getWorkspaceProjectLifecycle.mockResolvedValue({
      tenantId: owner.tenantId,
      deadline: null,
      rootKey: 'original-workspace-root',
    });
    const attachments = createWorkspaceAttachments(db);
    await expect(attachments.attach(root, owner, projectId, 'docs')).resolves.toEqual({
      ok: false,
      code: 'CONFLICT',
    });
    expect(db.reserveProjectWorkspace).not.toHaveBeenCalled();
  });

  it('creates an owned folder and exposes only its relative location', async () => {
    const db = storage();
    const attachments = createWorkspaceAttachments(db);
    await expect(attachments.attach(root, owner, projectId, 'docs')).resolves.toEqual({
      ok: true,
      value: { path: 'docs', origin: 'created' },
    });
    expect(db.activateProjectWorkspace).toHaveBeenCalledWith(
      expect.any(String),
      { projectId, tenantId: owner.tenantId },
      expect.any(String),
      {
        origin: 'created',
        identity: expect.objectContaining({
          device: expect.any(String),
          inode: expect.any(String),
        }),
      },
    );
  });

  it('links an existing folder and preserves its files', async () => {
    await mkdir(join(root, 'docs'));
    await writeFile(join(root, 'docs', 'notes'), 'existing notes');
    const attachments = createWorkspaceAttachments(storage());
    await expect(attachments.attach(root, owner, projectId, 'docs')).resolves.toEqual({
      ok: true,
      value: { path: 'docs', origin: 'linked' },
    });
    await expect(readFile(join(root, 'docs', 'notes'), 'utf8')).resolves.toBe('existing notes');
  });

  it('never creates on explicit link or links on explicit create', async () => {
    const attachments = createWorkspaceAttachments(storage());
    await expect(attachments.attach(root, owner, projectId, 'missing', 'link')).resolves.toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
    await expect(readFile(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
    await mkdir(join(root, 'existing'));
    await expect(attachments.attach(root, owner, projectId, 'existing', 'create')).resolves.toEqual(
      {
        ok: false,
        code: 'CONFLICT',
      },
    );
  });

  it('releases the claim if the project disappears before filesystem access', async () => {
    const db = storage();
    db.getChatProject.mockResolvedValueOnce(project).mockResolvedValueOnce(null);
    const attachments = createWorkspaceAttachments(db);
    await expect(attachments.attach(root, owner, projectId, 'docs')).resolves.toEqual({
      ok: false,
      code: 'PROJECT_NOT_FOUND',
    });
    expect(db.releaseProjectWorkspaceReservation).toHaveBeenCalledTimes(1);
    expect(db.activateProjectWorkspace).not.toHaveBeenCalled();
  });

  it('retains the claim if the result of activation is uncertain', async () => {
    const db = storage();
    db.activateProjectWorkspace.mockRejectedValueOnce(new Error('database connection lost'));
    const attachments = createWorkspaceAttachments(db);
    await expect(attachments.attach(root, owner, projectId, 'docs')).rejects.toThrow();
    expect(db.releaseProjectWorkspaceReservation).not.toHaveBeenCalled();
    expect(db.releaseProjectWorkspaceMutation).toHaveBeenCalledTimes(1);
  });
});
