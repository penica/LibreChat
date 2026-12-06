import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { browseWorkspaceFolders } from './browse';

const linux = process.platform === 'linux' ? describe : describe.skip;

linux('workspace folder browser', () => {
  let root: string;
  const listSelectableWorkspacePaths = jest.fn(async (_: string, paths: string[]) =>
    paths.map((path) => path !== 'b'),
  );
  const storage = { listSelectableWorkspacePaths };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'lc-browse-'));
    await Promise.all(
      ['z', 'a', 'b', '.librechat-workspace-internal'].map((name) => mkdir(join(root, name))),
    );
    await Promise.all([
      mkdir(join(root, 'a', 'child')),
      writeFile(join(root, 'file.txt'), 'private content'),
      symlink(join(root, 'a'), join(root, 'symlink'), 'dir'),
    ]);
    listSelectableWorkspacePaths.mockClear();
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it('paginates by name, omits files and unsafe entries, and batches claim checks', async () => {
    await expect(browseWorkspaceFolders(storage, root, '', undefined, 2)).resolves.toEqual({
      ok: true,
      value: {
        folders: [
          { name: 'a', selectable: true, selection: expect.stringMatching(/^[a-f0-9]{64}$/) },
          { name: 'b', selectable: false },
        ],
        nextCursor: 'b',
      },
    });
    expect(listSelectableWorkspacePaths).toHaveBeenCalledTimes(1);
    expect(listSelectableWorkspacePaths).toHaveBeenLastCalledWith(expect.any(String), ['a', 'b']);
    await expect(browseWorkspaceFolders(storage, root, '', 'b', 2)).resolves.toMatchObject({
      ok: true,
      value: { folders: [{ name: 'z' }] },
    });
    await expect(browseWorkspaceFolders(storage, root, 'a', undefined, 2)).resolves.toMatchObject({
      ok: true,
      value: { folders: [{ name: 'child' }] },
    });
  });

  it('rejects invalid paths and changes the selection when a directory is replaced', async () => {
    await expect(
      browseWorkspaceFolders(storage, root, '../outside', undefined, 2),
    ).resolves.toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    await expect(browseWorkspaceFolders(storage, root, 'symlink', undefined, 2)).resolves.toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    const before = await browseWorkspaceFolders(storage, root, '', undefined, 2);
    await rename(join(root, 'a'), join(root, 'old-a'));
    await mkdir(join(root, 'a'));
    const after = await browseWorkspaceFolders(storage, root, '', undefined, 2);
    if (!before.ok || !after.ok) throw new Error('Expected to list both directory versions');
    expect(before.value.folders[0].selection).not.toBe(after.value.folders[0].selection);
  });
});
