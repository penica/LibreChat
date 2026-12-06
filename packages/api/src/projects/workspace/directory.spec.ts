import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { withWorkspace } from './directory';

const linux = process.platform === 'linux' ? describe : describe.skip;

linux('withWorkspace', () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'librechat-workspace-'));
    root = join(base, 'root');
    await mkdir(root);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('creates a missing folder or links an existing folder without modifying it', async () => {
    const created = await withWorkspace(root, 'project', { create: true }, async (_, data) => data);
    expect(created).toMatchObject({ ok: true, value: { created: true } });
    await writeFile(join(root, 'project', 'sentinel'), 'original', { flag: 'wx' });
    const linked = await withWorkspace(root, 'project', { create: true }, async (_, data) => data);
    expect(linked).toMatchObject({ ok: true, value: { created: false } });
    if (created.ok && linked.ok) {
      expect(linked.value.identity).toEqual(created.value.identity);
    }
  });

  it('rejects symlinks in a workspace path and the configured root', async () => {
    const outside = join(base, 'outside');
    await mkdir(outside);
    await mkdir(join(outside, 'target'));
    await symlink(outside, join(root, 'escape'));
    const use = jest.fn();
    expect(await withWorkspace(root, 'escape/target', {}, use)).toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    expect(await withWorkspace(join(root, 'escape'), 'target', {}, use)).toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    expect(use).not.toHaveBeenCalled();
  });

  it('rejects replacement of a previously claimed folder', async () => {
    const result = await withWorkspace(root, 'project', { create: true }, async (_, data) => data);
    if (!result.ok) {
      throw new Error('Workspace creation failed');
    }
    await rename(join(root, 'project'), join(root, 'old'));
    await mkdir(join(root, 'project'));
    const use = jest.fn();
    expect(await withWorkspace(root, 'project', { expected: result.value.identity }, use)).toEqual({
      ok: false,
      code: 'REPLACED',
    });
    expect(use).not.toHaveBeenCalled();
  });
});
