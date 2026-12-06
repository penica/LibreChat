import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { WorkspaceIdentity } from './directory';
import { workspaceInternalPrefix } from './paths';
import { purgeWorkspaceFolder } from './purge';

const linux = process.platform === 'linux' ? describe : describe.skip;
const projectId = 'project';
const tenantId = 'tenant';
const path = 'docs';

linux('workspace folder purge', () => {
  let base: string;
  let root: string;
  let identity: WorkspaceIdentity;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'librechat-purge-'));
    root = join(base, 'root');
    await mkdir(root);
    await mkdir(join(root, path));
    const data = await stat(join(root, path), { bigint: true });
    identity = {
      device: String(data.dev),
      inode: String(data.ino),
      birth: String(data.birthtimeNs),
    };
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  function purge(origin: 'created' | 'linked' = 'created') {
    return purgeWorkspaceFolder({ root, projectId, tenantId, path, origin, identity });
  }

  it('removes a managed workspace and never follows links to other files', async () => {
    await mkdir(join(root, path, 'nested'));
    await writeFile(join(root, path, 'nested', 'notes'), 'project');
    const outside = join(base, 'outside');
    await writeFile(outside, 'sentinel');
    await symlink(outside, join(root, path, 'symlink'));

    await expect(purge()).resolves.toBe('removed');
    await expect(stat(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(outside, 'utf8')).resolves.toBe('sentinel');
    await expect(purge()).resolves.toBe('removed');
  });

  it('leaves linked workspaces alone', async () => {
    await writeFile(join(root, path, 'notes'), 'linked');
    await expect(purge('linked')).resolves.toBe('preserved');
    await expect(readFile(join(root, path, 'notes'), 'utf8')).resolves.toBe('linked');
  });

  it('refuses to delete a replacement at the original location', async () => {
    await rename(join(root, path), join(root, 'original'));
    await mkdir(join(root, path));
    await writeFile(join(root, path, 'notes'), 'replacement');

    await expect(purge()).resolves.toBe('replaced');
    await expect(readFile(join(root, path, 'notes'), 'utf8')).resolves.toBe('replacement');
  });

  it('checks creation time even when device and inode match', async () => {
    identity.birth = String(BigInt(identity.birth!) + BigInt(1));
    await expect(purge()).resolves.toBe('replaced');
    await expect(stat(join(root, path))).resolves.toBeDefined();
  });

  it('resumes the quarantined deletion without deleting a replacement', async () => {
    const hash = createHash('sha256')
      .update(JSON.stringify([tenantId, projectId, path, identity]))
      .digest('hex');
    const holding = join(root, workspaceInternalPrefix + hash);
    await mkdir(holding, { mode: 0o700 });
    await rename(join(root, path), join(holding, 'data'));
    await mkdir(join(root, path));
    await writeFile(join(root, path, 'notes'), 'replacement');

    await expect(purge()).resolves.toBe('removed');
    await expect(stat(holding)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(root, path, 'notes'), 'utf8')).resolves.toBe('replacement');
  });

  it('defers cleanup if the configured root is unavailable', async () => {
    await rename(root, join(base, 'unmounted'));
    await expect(purge()).resolves.toBe('retry');
  });
});
