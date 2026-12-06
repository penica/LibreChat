import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import type { TemporaryWorkspaceScope } from '@librechat/data-schemas';
import type { FileHandle } from 'node:fs/promises';
import { workspaceInternalPrefix } from './paths';

const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function mount(file: FileHandle): Promise<string | undefined> {
  const info = await readFile(`/proc/self/fdinfo/${file.fd}`, 'utf8');
  return /^mnt_id:\s+(\d+)$/m.exec(info)?.[1];
}

/** Open the server-owned temporary namespace of exactly one authenticated project chat. */
export async function inWorkspaceTemporary<T>(
  root: FileHandle,
  scope: TemporaryWorkspaceScope,
  create: boolean,
  run: (directory: FileHandle) => Promise<T>,
): Promise<T | null> {
  const tag = createHash('sha256')
    .update(
      JSON.stringify([
        scope.rootKey,
        scope.tenantId,
        scope.projectId,
        scope.user,
        scope.conversationId,
      ]),
    )
    .digest('hex');
  const target = `/proc/self/fd/${root.fd}/${workspaceInternalPrefix}tmp-${tag}`;
  if (create) {
    await mkdir(target, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const folder = await open(target, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!folder) return null;
  try {
    const stat = await folder.stat();
    const id = await mount(root);
    if (
      !id ||
      id !== (await mount(folder)) ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077
    ) {
      return null;
    }
    return await run(folder);
  } finally {
    await folder.close();
  }
}
