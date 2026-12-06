import { constants } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { workspaceSegments, workspaceInternalPrefix } from './paths';

const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const internal = workspaceInternalPrefix;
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
  if (!segments) {
    throw new Refusal('INVALID_PATH');
  }
  return segments;
}

async function inDirectory<T>(
  root: FileHandle,
  path: string[],
  run: (directory: FileHandle, mount: string) => Promise<T>,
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
    return await run(current, mount);
  } finally {
    if (current !== root) {
      await current.close();
    }
  }
}

async function verifiedFile(path: string, mount: string): Promise<FileHandle> {
  const candidate = await lstat(path, { bigint: true });
  if (!candidate.isFile() || candidate.nlink !== BigInt(1)) {
    throw new Refusal('INVALID_PATH');
  }
  const file = await open(path, noFollow | constants.O_RDONLY);
  try {
    const stat = await file.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== BigInt(1) ||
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

type Node = {
  name: string;
  identity: string;
  revision: string;
  children?: Node[];
};

async function inspectTree(
  dir: FileHandle,
  name: string,
  mount: string,
  budget: { left: number },
): Promise<Node> {
  if (--budget.left < 0) throw new Refusal('TOO_LARGE');
  const target = reference(dir, name);
  const stat = await lstat(target, { bigint: true });
  const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  const revision = `${stat.ctimeNs}:${stat.size}`;
  const node: Node = { name, identity, revision };
  if (!stat.isDirectory()) {
    if (!stat.isFile() || stat.nlink !== BigInt(1)) throw new Refusal('INVALID_PATH');
    const file = await verifiedFile(target, mount);
    await file.close();
    return node;
  }
  const folder = await open(target, noFollow | constants.O_DIRECTORY);
  try {
    await sameMount(folder, mount);
    const held = await folder.stat({ bigint: true });
    if (`${held.dev}:${held.ino}:${held.birthtimeNs}` !== identity) {
      throw new Refusal('CONFLICT');
    }
    const children: Node[] = [];
    const entries = await opendir(reference(folder, '.'));
    for await (const entry of entries) {
      if (!workspaceSegments(entry.name)) throw new Refusal('INVALID_PATH');
      children.push(await inspectTree(folder, entry.name, mount, budget));
    }
    children.sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));
    const after = await folder.stat({ bigint: true });
    if (`${after.ctimeNs}:${after.size}` !== revision) throw new Refusal('CONFLICT');
    return { ...node, children };
  } finally {
    await folder.close();
  }
}

async function deleteTree(dir: FileHandle, node: Node, mount: string): Promise<void> {
  const target = reference(dir, node.name);
  const stat = await lstat(target, { bigint: true });
  if (
    `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` !== node.identity ||
    `${stat.ctimeNs}:${stat.size}` !== node.revision
  ) {
    throw new Refusal('CONFLICT');
  }
  if (!node.children) {
    await unlink(target);
    return;
  }
  const folder = await open(target, noFollow | constants.O_DIRECTORY);
  try {
    await sameMount(folder, mount);
    const held = await folder.stat({ bigint: true });
    if (`${held.dev}:${held.ino}:${held.birthtimeNs}` !== node.identity) {
      throw new Refusal('CONFLICT');
    }
    for (const child of node.children) {
      await deleteTree(folder, child, mount);
    }
    const final = await lstat(target, { bigint: true });
    if (`${final.dev}:${final.ino}:${final.birthtimeNs}` !== node.identity) {
      throw new Refusal('CONFLICT');
    }
    await rmdir(target);
  } finally {
    await folder.close();
  }
}

function deletionDigest(path: string, tree: Node): string {
  return createHash('sha256')
    .update(JSON.stringify([path, tree]))
    .digest('hex');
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
            if (!workspaceSegments(item.name) || (!item.isFile() && !item.isDirectory())) {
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

    createDirectory(path: string) {
      return result(async () => {
        const segments = parts(path);
        const leaf = segments.pop()!;
        return inDirectory(root, segments, async (dir) => {
          await mkdir(reference(dir, leaf), { mode: 0o700 });
          return { created: true as const };
        });
      });
    },

    inspectTemporary(path: string) {
      return result(async () => {
        const segments = parts(path);
        const leaf = segments.pop()!;
        return inDirectory(root, segments, async (dir, mount) => {
          const target = reference(dir, leaf);
          const stat = await lstat(target, { bigint: true });
          if (stat.birthtimeNs <= BigInt(0)) throw new Refusal('UNAVAILABLE');
          if (!stat.isFile() && !stat.isDirectory()) throw new Refusal('INVALID_PATH');
          const file = stat.isDirectory()
            ? await open(target, noFollow | constants.O_DIRECTORY)
            : await verifiedFile(target, mount);
          try {
            await sameMount(file, mount);
            const held = await file.stat({ bigint: true });
            if (
              held.dev !== stat.dev ||
              held.ino !== stat.ino ||
              held.birthtimeNs !== stat.birthtimeNs
            ) {
              throw new Refusal('CONFLICT');
            }
            return {
              identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
              kind: stat.isDirectory() ? ('directory' as const) : ('file' as const),
            };
          } finally {
            await file.close();
          }
        });
      });
    },

    removeTemporary(path: string, expected: { identity: string; kind: 'file' | 'directory' }) {
      return result(async () => {
        const segments = parts(path);
        const leaf = segments.pop()!;
        return inDirectory(root, segments, async (dir, mount) => {
          const budget = { left: 1 };
          const tree = await inspectTree(dir, leaf, mount, budget);
          if (
            tree.identity !== expected.identity ||
            (tree.children !== undefined ? 'directory' : 'file') !== expected.kind
          ) {
            throw new Refusal('CONFLICT');
          }
          await deleteTree(dir, tree, mount);
          return { removed: true as const };
        });
      });
    },

    previewDeletion(path: string) {
      return result(async () => {
        const segments = parts(path);
        const leaf = segments.pop()!;
        return inDirectory(root, segments, async (dir, mount) => {
          const budget = { left: limits.entries };
          const tree = await inspectTree(dir, leaf, mount, budget);
          return {
            digest: deletionDigest(path, tree),
            entries: limits.entries - budget.left,
          };
        });
      });
    },

    removeConfirmed(path: string, reviewedDigest: string) {
      return result(async () => {
        const segments = parts(path);
        const leaf = segments.pop()!;
        return inDirectory(root, segments, async (dir, mount) => {
          const budget = { left: limits.entries };
          const tree = await inspectTree(dir, leaf, mount, budget);
          if (deletionDigest(path, tree) !== reviewedDigest) {
            throw new Refusal('CONFLICT');
          }
          await deleteTree(dir, tree, mount);
          return { removed: limits.entries - budget.left };
        });
      });
    },

    write(
      path: string,
      content: Buffer,
      mode: 'create' | 'replace',
      temporary?: { expected?: string },
    ) {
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
              if (
                temporary &&
                temporary.expected !== `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
              ) {
                throw new Refusal('CONFLICT');
              }
              expected = stat;
              permissions = Number(stat.mode & BigInt(0o777));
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
            const created = temporary ? await file.stat({ bigint: true }) : undefined;
            if (created && created.birthtimeNs <= BigInt(0)) throw new Refusal('UNAVAILABLE');
            if (expected) {
              const current = await lstat(target, { bigint: true });
              if (
                !current.isFile() ||
                current.nlink !== BigInt(1) ||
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
            return {
              bytes: content.length,
              ...(created
                ? { identity: `${created.dev}:${created.ino}:${created.birthtimeNs}` }
                : {}),
            };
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
