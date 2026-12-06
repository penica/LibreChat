import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, opendir, readFile, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { workspaceSegments } from './paths';

const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const internal = '.librechat-workspace-';
type Code = 'INVALID_PATH' | 'NOT_FOUND' | 'CONFLICT' | 'TOO_LARGE' | 'UNAVAILABLE';
type Result<T> = { ok: true; value: T } | { ok: false; code: Code };

class Refusal extends Error {
  constructor(readonly code: Code) {
    super(code);
  }
}

function reference(dir: FileHandle, name: string): string {
  return `/proc/self/fd/${dir.fd}/${name}`;
}

async function mountId(file: FileHandle): Promise<string> {
  const info = await readFile(`/proc/self/fdinfo/${file.fd}`, 'utf8');
  const id = /^mnt_id:\s+(\d+)$/m.exec(info)?.[1];
  if (!id) {
    throw new Refusal('UNAVAILABLE');
  }
  return id;
}

async function sameMount(file: FileHandle, root: string): Promise<void> {
  if ((await mountId(file)) !== root) {
    throw new Refusal('INVALID_PATH');
  }
}

async function result<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof Refusal) {
      return { ok: false, code: error.code };
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return { ok: false, code: 'NOT_FOUND' };
    if (code === 'EEXIST') return { ok: false, code: 'CONFLICT' };
    if (code === 'ELOOP' || code === 'ENOTDIR') return { ok: false, code: 'INVALID_PATH' };
    if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(code ?? '')) {
      return { ok: false, code: 'UNAVAILABLE' };
    }
    throw error;
  }
}

function parts(path: string): string[] {
  const segments = workspaceSegments(path);
  if (!segments || segments.some((name) => name.startsWith(internal))) {
    throw new Refusal('INVALID_PATH');
  }
  return segments;
}

async function inDirectory<T>(
  root: FileHandle,
  path: string[],
  use: (directory: FileHandle, mount: string) => Promise<T>,
): Promise<T> {
  const mount = await mountId(root);
  let current = root;
  try {
    for (const name of path) {
      const next = await open(reference(current, name), noFollow | constants.O_DIRECTORY);
      const previous = current;
      current = next;
      if (previous !== root) {
        await previous.close();
      }
      await sameMount(current, mount);
    }
    return await use(current, mount);
  } finally {
    if (current !== root) {
      await current.close();
    }
  }
}

async function verifiedFile(path: string, mount: string): Promise<FileHandle> {
  const candidate = await lstat(path, { bigint: true });
  if (!candidate.isFile() || candidate.nlink !== 1n) {
    throw new Refusal('INVALID_PATH');
  }
  const file = await open(path, noFollow | constants.O_RDONLY);
  try {
    const stat = await file.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.dev !== candidate.dev ||
      stat.ino !== candidate.ino
    ) {
      throw new Refusal('INVALID_PATH');
    }
    await sameMount(file, mount);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Operations run against the already-authorized workspace descriptor. */
export function workspaceFiles(root: FileHandle, limits: { bytes: number; entries: number }) {
  return {
    list(path = '') {
      return result(() =>
        inDirectory(root, path === '' ? [] : parts(path), async (dir) => {
          const stream = await opendir(reference(dir, '.'));
          const entries: Array<{ name: string; kind: 'directory' | 'file' }> = [];
          let scanned = 0;
          for await (const item of stream) {
            if (scanned++ >= limits.entries) {
              return { entries, truncated: true };
            }
            if (
              item.name.startsWith(internal) ||
              !workspaceSegments(item.name) ||
              (!item.isFile() && !item.isDirectory())
            ) {
              continue;
            }
            entries.push({ name: item.name, kind: item.isDirectory() ? 'directory' : 'file' });
          }
          return { entries, truncated: false };
        }),
      );
    },

    read(path: string) {
      return result(async () => {
        const segments = parts(path);
        const leaf = segments.pop()!;
        return inDirectory(root, segments, async (dir, mount) => {
          const file = await verifiedFile(reference(dir, leaf), mount);
          try {
            const buffer = Buffer.alloc(limits.bytes + 1);
            let length = 0;
            while (length < buffer.length) {
              const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
              if (bytesRead === 0) break;
              length += bytesRead;
            }
            if (length > limits.bytes) {
              throw new Refusal('TOO_LARGE');
            }
            return buffer.subarray(0, length);
          } finally {
            await file.close();
          }
        });
      });
    },

    write(path: string, content: Buffer, mode: 'create' | 'replace') {
      return result(async () => {
        const segments = parts(path);
        const leaf = segments.pop()!;
        if (content.length > limits.bytes) {
          throw new Refusal('TOO_LARGE');
        }
        return inDirectory(root, segments, async (dir, mount) => {
          const target = reference(dir, leaf);
          let permissions = 0o600;
          let expected: { dev: bigint; ino: bigint; ctimeNs: bigint } | undefined;
          if (mode === 'replace') {
            const existing = await verifiedFile(target, mount);
            try {
              const stat = await existing.stat({ bigint: true });
              expected = stat;
              permissions = Number(stat.mode & 0o777n);
            } finally {
              await existing.close();
            }
          }
          const temp = reference(dir, internal + randomUUID());
          const file = await open(temp, 'wx', 0o600);
          try {
            await file.writeFile(content);
            await file.chmod(permissions);
            await file.sync();
            if (expected) {
              const current = await lstat(target, { bigint: true });
              if (
                !current.isFile() ||
                current.nlink !== 1n ||
                current.dev !== expected.dev ||
                current.ino !== expected.ino ||
                current.ctimeNs !== expected.ctimeNs
              ) {
                throw new Refusal('CONFLICT');
              }
              await rename(temp, target);
            } else {
              await link(temp, target);
            }
            return { bytes: content.length };
          } finally {
            await file.close();
            await unlink(temp).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
            });
          }
        });
      });
    },
  };
}
