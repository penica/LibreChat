import { constants } from 'node:fs';
import { isAbsolute, parse, resolve } from 'node:path';
import { mkdir, open, readFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { workspaceSegments } from './paths';

const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export interface WorkspaceIdentity {
  device: string;
  inode: string;
  birth?: string;
}

export type WorkspaceOpenResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'INVALID_PATH' | 'UNAVAILABLE' | 'REPLACED' | 'EXISTS' };

function child(parent: FileHandle, name: string): string {
  return `/proc/self/fd/${parent.fd}/${name}`;
}

export async function workspaceMount(folder: FileHandle): Promise<string | undefined> {
  const info = await readFile(`/proc/self/fdinfo/${folder.fd}`, 'utf8');
  return /^mnt_id:\s+(\d+)$/m.exec(info)?.[1];
}

export async function workspaceIdentity(folder: FileHandle): Promise<WorkspaceIdentity> {
  const stat = await folder.stat({ bigint: true });
  return {
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    ...(stat.birthtimeNs > BigInt(0) ? { birth: stat.birthtimeNs.toString() } : {}),
  };
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Walk one component at a time from open directory descriptors, never following symlinks. */
async function withDirectory<T>(
  root: string,
  path: string | null,
  options: {
    create?: boolean;
    exclusive?: boolean;
    confined?: boolean;
    expected?: WorkspaceIdentity;
  },
  run: (
    folder: FileHandle,
    details: { identity: WorkspaceIdentity; created: boolean },
  ) => Promise<T>,
): Promise<WorkspaceOpenResult<T>> {
  const segments = path === null ? [] : workspaceSegments(path);
  const base = resolve(root);
  if (!segments || !isAbsolute(root) || base === parse(base).root) {
    return { ok: false, code: 'INVALID_PATH' };
  }
  if (process.platform !== 'linux') {
    return { ok: false, code: 'UNAVAILABLE' };
  }

  let folder: FileHandle | undefined;
  let created = false;
  try {
    try {
      folder = await open('/', flags);
      const parents = base.slice(1).split('/');
      let mount: string | undefined;
      for (const [index, name] of [...parents, ...segments].entries()) {
        const target = child(folder, name);
        const leaf = index === parents.length + segments.length - 1;
        if (leaf && options.create && !options.expected) {
          try {
            await mkdir(target, { mode: 0o700 });
            created = true;
          } catch (error) {
            if (errorCode(error) === 'EEXIST' && options.exclusive) {
              return { ok: false, code: 'EXISTS' };
            }
            if (errorCode(error) !== 'EEXIST') {
              throw error;
            }
          }
        }
        const next = await open(target, flags);
        const previous = folder;
        folder = next;
        await previous.close();
        if (options.confined && index >= parents.length - 1) {
          const current = await workspaceMount(folder);
          if (!current || (mount !== undefined && mount !== current)) {
            return { ok: false, code: 'INVALID_PATH' };
          }
          mount = current;
        }
      }
    } catch (error) {
      if (['ELOOP', 'ENOTDIR'].includes(errorCode(error) ?? '')) {
        return { ok: false, code: 'INVALID_PATH' };
      }
      if (['ENOENT', 'EACCES', 'EPERM', 'EROFS'].includes(errorCode(error) ?? '')) {
        return { ok: false, code: 'UNAVAILABLE' };
      }
      throw error;
    }
    const identity = await workspaceIdentity(folder);
    if (
      options.expected &&
      (identity.device !== options.expected.device ||
        identity.inode !== options.expected.inode ||
        (options.expected.birth !== undefined && identity.birth !== options.expected.birth))
    ) {
      return { ok: false, code: 'REPLACED' };
    }
    return { ok: true, value: await run(folder, { identity, created }) };
  } finally {
    await folder?.close();
  }
}

export function withWorkspace<T>(
  root: string,
  path: string,
  options: {
    create?: boolean;
    exclusive?: boolean;
    confined?: boolean;
    expected?: WorkspaceIdentity;
  },
  run: (
    folder: FileHandle,
    details: { identity: WorkspaceIdentity; created: boolean },
  ) => Promise<T>,
): Promise<WorkspaceOpenResult<T>> {
  return withDirectory(root, path, options, run);
}

/** Opens only the admin-configured root, without accepting a project-supplied path. */
export function withWorkspaceRoot<T>(
  root: string,
  run: (folder: FileHandle) => Promise<T>,
): Promise<WorkspaceOpenResult<T>> {
  return withDirectory(root, null, {}, run);
}
