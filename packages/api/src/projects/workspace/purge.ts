import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { WorkspaceIdentity } from './directory';
import { withWorkspaceRoot } from './directory';
import { workspaceSegments, workspaceInternalPrefix } from './paths';

const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
type Outcome = 'removed' | 'preserved' | 'retry' | 'replaced';

function ref(dir: FileHandle, name: string) {
  return `/proc/self/fd/${dir.fd}/${name}`;
}

function errno(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function mountId(file: FileHandle) {
  return /^mnt_id:\s+(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${file.fd}`, 'utf8'))?.[1];
}

function sameIdentity(stat: Awaited<ReturnType<typeof lstat>>, expected: WorkspaceIdentity) {
  return (
    stat.isDirectory() &&
    String(stat.dev) === expected.device &&
    String(stat.ino) === expected.inode &&
    (expected.birth === undefined ||
      ('birthtimeNs' in stat && String(stat.birthtimeNs) === expected.birth))
  );
}

async function matches(target: string, expected: WorkspaceIdentity) {
  return sameIdentity(await lstat(target, { bigint: true }), expected);
}

/** Quarantined workspaces may contain symlinks, but cleanup never opens their targets. */
async function empty(dir: FileHandle, mount: string): Promise<void> {
  const entries = await opendir(ref(dir, '.'));
  for await (const entry of entries) {
    const target = ref(dir, entry.name);
    const stat = await lstat(target, { bigint: true });
    if (!stat.isDirectory()) {
      await unlink(target);
      continue;
    }
    const sub = await open(target, flags);
    try {
      const current = await sub.stat({ bigint: true });
      if (current.dev !== stat.dev || current.ino !== stat.ino || (await mountId(sub)) !== mount) {
        throw new Error('Workspace cleanup crossed a directory boundary');
      }
      await empty(sub, mount);
      if (!(await matches(target, { device: String(stat.dev), inode: String(stat.ino) }))) {
        throw new Error('Workspace cleanup directory changed');
      }
      await rmdir(target);
    } finally {
      await sub.close();
    }
  }
}

async function openParent(root: FileHandle, path: string[], mount: string): Promise<FileHandle> {
  let parent = root;
  try {
    for (const name of path) {
      const next = await open(ref(parent, name), flags);
      const previous = parent;
      parent = next;
      if (previous !== root) await previous.close();
      if ((await mountId(parent)) !== mount) throw new Error('Workspace parent mount changed');
    }
    return parent;
  } catch (error) {
    if (parent !== root) await parent.close();
    throw error;
  }
}

/**
 * Remove an expired managed workspace. Move it into a private, deterministic holding folder
 * first, so a retry can resume without deleting a newly created replacement at the original path.
 */
export async function purgeWorkspaceFolder(input: {
  root: string;
  projectId: string;
  tenantId: string | null;
  path: string;
  origin: 'created' | 'linked';
  identity: WorkspaceIdentity;
}): Promise<Outcome> {
  if (input.origin === 'linked') return 'preserved';
  if (!input.identity.birth) return 'retry';
  const segments = workspaceSegments(input.path);
  if (!segments) return 'replaced';
  const leaf = segments.pop()!;
  const hash = createHash('sha256')
    .update(JSON.stringify([input.tenantId, input.projectId, input.path, input.identity]))
    .digest('hex');
  try {
    const result = await withWorkspaceRoot<Outcome>(input.root, async (root) => {
      const mount = await mountId(root);
      if (!mount) return 'retry';
      const holdingPath = ref(root, workspaceInternalPrefix + hash);
      await mkdir(holdingPath, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const holding = await open(holdingPath, flags);
      try {
        const owner = await holding.stat();
        if (
          owner.uid !== process.getuid?.() ||
          (owner.mode & 0o077) !== 0 ||
          (await mountId(holding)) !== mount
        ) {
          return 'retry';
        }
        const target = ref(holding, 'data');
        const alreadyMoved = await matches(target, input.identity).catch((error) => {
          if (errno(error) === 'ENOENT') return null;
          throw error;
        });
        if (alreadyMoved === false) return 'replaced';
        if (alreadyMoved === null) {
          const parent = await openParent(root, segments, mount);
          try {
            const source = ref(parent, leaf);
            const current = await matches(source, input.identity).catch((error) => {
              if (errno(error) === 'ENOENT') return null;
              throw error;
            });
            if (current === null) {
              await rmdir(holdingPath);
              return 'removed';
            }
            if (!current) {
              await rmdir(holdingPath);
              return 'replaced';
            }
            const original = await open(source, flags);
            try {
              const originalStat = await original.stat({ bigint: true });
              if (!sameIdentity(originalStat, input.identity)) {
                return 'replaced';
              }
              if ((await mountId(original)) !== mount) return 'retry';
              await rename(source, target);
            } finally {
              await original.close();
            }
          } finally {
            if (parent !== root) await parent.close();
          }
        }

        const moved = await open(target, flags);
        try {
          const info = await moved.stat({ bigint: true });
          if (!sameIdentity(info, input.identity)) {
            return 'replaced';
          }
          if ((await mountId(moved)) !== mount) return 'retry';
          await empty(moved, mount);
          if (!(await matches(target, input.identity))) return 'replaced';
          await rmdir(target);
        } finally {
          await moved.close();
        }
        await rmdir(holdingPath);
        return 'removed';
      } finally {
        await holding.close();
      }
    });
    return result.ok ? result.value : 'retry';
  } catch {
    return 'retry';
  }
}
