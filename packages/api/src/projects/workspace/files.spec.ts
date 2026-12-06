import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { withWorkspace } from './directory';
import { workspaceFiles } from './files';

const linux = process.platform === 'linux' ? describe : describe.skip;
const limits = { bytes: 32, entries: 4 };

linux('project workspace files', () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'librechat-workspace-files-'));
    root = join(base, 'project');
    await mkdir(root);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function use<T>(run: (file: FileHandle) => Promise<T>): Promise<T> {
    const current = await withWorkspace(base, 'project', {}, run);
    if (!current.ok) throw new Error(current.code);
    return current.value;
  }

  it('reads live binary data and creates and replaces actual server files', async () => {
    await mkdir(join(root, 'docs'));
    await use(async (folder) => {
      const files = workspaceFiles(folder, limits);
      await expect(files.write('docs/data', Buffer.from([0, 255]), 'create')).resolves.toEqual({
        ok: true,
        value: { bytes: 2 },
      });
      await expect(files.read('docs/data')).resolves.toEqual({
        ok: true,
        value: Buffer.from([0, 255]),
      });
      await writeFile(join(root, 'docs/data'), 'server edit');
      await expect(files.read('docs/data')).resolves.toEqual({
        ok: true,
        value: Buffer.from('server edit'),
      });
      await expect(files.write('docs/data', Buffer.from('collision'), 'create')).resolves.toEqual({
        ok: false,
        code: 'CONFLICT',
      });
      await expect(files.write('docs/data', Buffer.from('chat edit'), 'replace')).resolves.toEqual({
        ok: true,
        value: { bytes: 9 },
      });
    });
    await expect(readFile(join(root, 'docs/data'), 'utf8')).resolves.toBe('chat edit');
  });

  it('rejects symlinks, hard links and traversal without overwriting outside files', async () => {
    const outside = join(base, 'outside');
    await writeFile(outside, 'sentinel');
    await symlink(outside, join(root, 'symlink'));
    await symlink(base, join(root, 'escaped'));
    await link(outside, join(root, 'hardlink'));
    await use(async (folder) => {
      const files = workspaceFiles(folder, limits);
      for (const path of ['symlink', 'escaped/outside', 'hardlink', '../outside']) {
        await expect(files.read(path)).resolves.toEqual({ ok: false, code: 'INVALID_PATH' });
        await expect(files.write(path, Buffer.from('no'), 'replace')).resolves.toEqual({
          ok: false,
          code: 'INVALID_PATH',
        });
      }
    });
    await expect(readFile(outside, 'utf8')).resolves.toBe('sentinel');
  });

  it('applies deletion only to the same target tree that was reviewed', async () => {
    await use(async (folder) => {
      const files = workspaceFiles(folder, limits);
      await expect(files.createDirectory('draft')).resolves.toEqual({
        ok: true,
        value: { created: true },
      });
      await files.write('draft/notes', Buffer.from('original'), 'create');
      const reviewed = await files.previewDeletion('draft');
      if (!reviewed.ok) throw new Error(reviewed.code);
      expect(reviewed.value.entries).toBe(2);

      await writeFile(join(root, 'draft/notes'), 'new content');
      await expect(files.removeConfirmed('draft', reviewed.value.digest)).resolves.toEqual({
        ok: false,
        code: 'CONFLICT',
      });
      await expect(readFile(join(root, 'draft/notes'), 'utf8')).resolves.toBe('new content');

      const current = await files.previewDeletion('draft');
      if (!current.ok) throw new Error(current.code);
      await expect(files.removeConfirmed('draft', current.value.digest)).resolves.toEqual({
        ok: true,
        value: { removed: 2 },
      });
    });
    await expect(readFile(join(root, 'draft/notes'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to review trees with symlinks or more entries than the configured limit', async () => {
    await mkdir(join(root, 'large'));
    for (const name of ['a', 'b', 'c', 'd']) await writeFile(join(root, 'large', name), '');
    await mkdir(join(root, 'linked'));
    await symlink('../large', join(root, 'linked/escape'));
    await use(async (folder) => {
      const files = workspaceFiles(folder, limits);
      await expect(files.previewDeletion('large')).resolves.toEqual({
        ok: false,
        code: 'TOO_LARGE',
      });
      await expect(files.previewDeletion('linked')).resolves.toEqual({
        ok: false,
        code: 'INVALID_PATH',
      });
    });
  });

  it('limits reads, writes and directory scans', async () => {
    await writeFile(join(root, 'large'), Buffer.alloc(33));
    for (const name of ['a', 'b', 'c', 'd']) await writeFile(join(root, name), '');
    await use(async (folder) => {
      const files = workspaceFiles(folder, limits);
      await expect(files.read('large')).resolves.toEqual({ ok: false, code: 'TOO_LARGE' });
      await expect(files.write('new', Buffer.alloc(33), 'create')).resolves.toEqual({
        ok: false,
        code: 'TOO_LARGE',
      });
      await expect(files.list()).resolves.toMatchObject({
        ok: true,
        value: { truncated: true },
      });
    });
  });
});
