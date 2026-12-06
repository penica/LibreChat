import { constants } from 'node:fs';
import { open, opendir } from 'node:fs/promises';
import type { ProjectWorkspaceMethods } from '@librechat/data-schemas';
import type { TWorkspaceFolderPage } from 'librechat-data-provider';
import type { FileHandle } from 'node:fs/promises';
import { withWorkspace, withWorkspaceRoot, workspaceIdentity, workspaceMount } from './directory';
import { workspaceRootKey, workspaceSelection } from './attachment';
import { workspaceSegments } from './paths';

const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
type Storage = Pick<ProjectWorkspaceMethods, 'listSelectableWorkspacePaths'>;
type Result =
  | { ok: true; value: TWorkspaceFolderPage }
  | { ok: false; code: 'INVALID_PATH' | 'UNAVAILABLE' };

function validName(name: string): boolean {
  return Buffer.byteLength(name) <= 255 && workspaceSegments(name)?.length === 1;
}

export async function browseWorkspaceFolders(
  storage: Storage,
  root: string,
  path: string,
  cursor: string | undefined,
  limit: number,
): Promise<Result> {
  if (
    Buffer.byteLength(path) > 4000 ||
    (path !== '' && !workspaceSegments(path)) ||
    (cursor !== undefined && !validName(cursor))
  ) {
    return { ok: false, code: 'INVALID_PATH' };
  }

  async function list(folder: FileHandle): Promise<TWorkspaceFolderPage> {
    const mount = await workspaceMount(folder);
    if (!mount) throw new Error('Workspace directory mount unavailable');
    const base = `/proc/self/fd/${folder.fd}`;
    const entries = await opendir(base);
    // Keep at most one page plus a lookahead in memory, even in a very large directory.
    const names: string[] = [];
    for await (const entry of entries) {
      const { name } = entry;
      if (
        !entry.isDirectory() ||
        !validName(name) ||
        (cursor !== undefined && name <= cursor) ||
        (names.length > limit && name >= names[limit])
      )
        continue;
      const at = names.findIndex((other) => other > name);
      names.splice(at < 0 ? names.length : at, 0, name);
      if (names.length > limit + 1) names.pop();
    }

    const rows: { name: string; path: string; selection: string }[] = [];
    for (const name of names.slice(0, limit)) {
      let child: FileHandle | undefined;
      try {
        child = await open(`${base}/${name}`, flags);
        if ((await workspaceMount(child)) !== mount) continue;
        const relative = path ? `${path}/${name}` : name;
        if (Buffer.byteLength(relative) > 4000) continue;
        const identity = await workspaceIdentity(child);
        rows.push({ name, path: relative, selection: workspaceSelection(relative, identity) });
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (!code || !['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(code)) throw error;
      } finally {
        await child?.close();
      }
    }
    const selectable = rows.length
      ? await storage.listSelectableWorkspacePaths(
          workspaceRootKey(root),
          rows.map((row) => row.path),
        )
      : [];
    return {
      folders: rows.map(({ name, selection }, i) => ({
        name,
        selectable: selectable[i],
        ...(selectable[i] ? { selection } : {}),
      })),
      ...(names.length > limit ? { nextCursor: names[limit - 1] } : {}),
    };
  }

  const opened = path
    ? await withWorkspace(root, path, { confined: true }, list)
    : await withWorkspaceRoot(root, list);
  return opened.ok
    ? opened
    : { ok: false, code: opened.code === 'INVALID_PATH' ? 'INVALID_PATH' : 'UNAVAILABLE' };
}
