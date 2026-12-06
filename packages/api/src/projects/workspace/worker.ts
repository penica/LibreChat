import { randomUUID } from 'node:crypto';
import type { ChatProjectMethods, ProjectWorkspaceMethods } from '@librechat/data-schemas';
import { workspaceRootKey } from './attachment';
import { purgeWorkspaceFolder } from './purge';

type Storage = Pick<
  ChatProjectMethods,
  'listExpiredWorkspaceProjects' | 'canPurgeWorkspaceProject' | 'finalizeExpiredWorkspaceProject'
> &
  Pick<
    ProjectWorkspaceMethods,
    | 'getProjectWorkspace'
    | 'scheduleProjectWorkspaceDeletion'
    | 'listDueProjectWorkspaces'
    | 'beginProjectWorkspacePurge'
    | 'finishProjectWorkspacePurge'
  >;

type Config = { root: string; intervalMs: number; leaseMs: number; batchSize: number };

type Cleanup = {
  run: (now?: Date) => Promise<void>;
  start: () => void;
  stop: () => Promise<void>;
};

export function createWorkspaceCleanup(
  config: Config,
  storage: Storage,
  onError: (error: unknown) => void,
  purge: typeof purgeWorkspaceFolder = purgeWorkspaceFolder,
): Cleanup {
  const key = workspaceRootKey(config.root);
  let cursor: string | undefined;
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function sweep(now: Date) {
    const archived = await storage.listExpiredWorkspaceProjects(now, config.batchSize, cursor);
    cursor =
      archived.length === config.batchSize ? archived[archived.length - 1]?.projectId : undefined;
    // A prior request may have archived the project but lost its registry write.
    for (const { projectId, tenantId, deadline } of archived) {
      const project = { projectId, tenantId };
      try {
        const claim = await storage.getProjectWorkspace(key, project);
        if (claim?.state.phase === 'active') {
          await storage.scheduleProjectWorkspaceDeletion(key, project, deadline);
        }
      } catch (error) {
        onError(error);
      }
    }

    const due = await storage.listDueProjectWorkspaces(key, now, config.batchSize);
    for (const claim of due) {
      const { projectId, tenantId, path } = claim;
      if (claim.state.phase !== 'deleted' && claim.state.phase !== 'purging') continue;
      const { deadline, origin, identity } = claim.state;
      const project = { projectId, tenantId };
      try {
        const token = randomUUID();
        const startedAt = new Date();
        const action = await storage.beginProjectWorkspacePurge(
          key,
          project,
          now,
          new Date(Math.max(startedAt.getTime(), now.getTime()) + config.leaseMs),
          token,
        );
        if (!action) continue;
        if (!(await storage.canPurgeWorkspaceProject(projectId, tenantId, deadline))) {
          onError(new Error('Archived project did not match its workspace cleanup claim'));
          continue;
        }
        if (action === 'remove') {
          const outcome = await purge({ ...project, root: config.root, path, origin, identity });
          if (outcome === 'retry' || outcome === 'replaced') {
            onError(new Error('Managed workspace cleanup deferred'));
            continue;
          }
        }
        if (await storage.finalizeExpiredWorkspaceProject(projectId, tenantId, deadline)) {
          await storage.finishProjectWorkspacePurge(key, project, token);
        }
      } catch (error) {
        onError(error);
      }
    }
  }

  function run(now = new Date()) {
    if (active) return active;
    if (stopped) return Promise.resolve();
    active = sweep(now)
      .catch(onError)
      .finally(() => {
        active = undefined;
      });
    return active;
  }

  function schedule() {
    if (stopped || timer) return;
    timer = setTimeout(async () => {
      timer = undefined;
      await run();
      schedule();
    }, config.intervalMs);
    timer.unref();
  }

  return {
    run,
    start() {
      void run().then(schedule);
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await active;
    },
  };
}
