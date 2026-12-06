import { logger, isValidObjectIdString } from '@librechat/data-schemas';
import type { AppConfig, ChatProjectMethods } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import { createWorkspaceAttachments } from './attachment';
import { createWorkspaceLifecycle } from './lifecycle';
import { getSafeErrorMetadata } from '~/utils/errors';

type Storage = Parameters<typeof createWorkspaceAttachments>[0] &
  Parameters<typeof createWorkspaceLifecycle>[0] &
  Pick<ChatProjectMethods, 'listRecoverableWorkspaceProjects'>;

interface WorkspaceRequest extends Request {
  config?: AppConfig;
  user?: { id: string; tenantId?: string; _id?: { toString(): string } };
}

const status = {
  DISABLED: 404,
  PROJECT_NOT_FOUND: 404,
  INVALID_PATH: 400,
  CONFLICT: 409,
  EXPIRED: 410,
  UNAVAILABLE: 503,
} as const;

function send<T>(
  res: Response,
  result: { ok: true; value: T } | { ok: false; code: keyof typeof status },
  success = 200,
): Response {
  if (result.ok) {
    return res.status(success).json(result.value);
  }
  return res.status(status[result.code]).json({
    error: 'Project workspace unavailable',
    code: `PROJECT_WORKSPACE_${result.code}`,
  });
}

function failed(res: Response, error: unknown): Response {
  logger.error('[projects] Workspace operation failed', getSafeErrorMetadata(error));
  return res.status(500).json({
    error: 'Project workspace unavailable',
    code: 'PROJECT_WORKSPACE_UNAVAILABLE',
  });
}

function actor(req: WorkspaceRequest) {
  return { id: req.user?.id ?? req.user?._id?.toString() ?? '', tenantId: req.user?.tenantId };
}

export function createWorkspaceHandlers(
  storage: Storage,
  deleteProject: (req: WorkspaceRequest, res: Response) => Promise<Response>,
) {
  const attachment = createWorkspaceAttachments(storage);
  const lifecycle = createWorkspaceLifecycle(storage);

  return {
    async listDeleted(req: WorkspaceRequest, res: Response): Promise<Response> {
      const current = actor(req);
      if (!req.config?.projects?.workspace || !current.id) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      const cursor = req.query.cursor;
      if (cursor !== undefined && (typeof cursor !== 'string' || !isValidObjectIdString(cursor))) {
        return res.status(400).json({ error: 'Invalid workspace cursor' });
      }
      try {
        const value = await storage.listRecoverableWorkspaceProjects(
          current.id,
          current.tenantId || null,
          new Date(),
          cursor,
        );
        return send(res, { ok: true, value });
      } catch (error) {
        return failed(res, error);
      }
    },

    async get(req: WorkspaceRequest, res: Response): Promise<Response> {
      const { projectId } = req.params;
      if (!isValidObjectIdString(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      try {
        const root = req.config?.projects?.workspace?.root;
        const result = await attachment.get(root, actor(req), projectId);
        return send(res, result.ok ? { ok: true, value: { workspace: result.value } } : result);
      } catch (error) {
        return failed(res, error);
      }
    },

    async attach(req: WorkspaceRequest, res: Response): Promise<Response> {
      const { projectId } = req.params;
      const root = req.config?.projects?.workspace?.root;
      if (!root || !isValidObjectIdString(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      const path = req.body?.path;
      if (typeof path !== 'string' || Buffer.byteLength(path) > 4000) {
        return send(res, { ok: false, code: 'INVALID_PATH' });
      }
      try {
        const result = await attachment.attach(root, actor(req), projectId, path);
        return send(
          res,
          result.ok ? { ok: true, value: { workspace: result.value } } : result,
          201,
        );
      } catch (error) {
        return failed(res, error);
      }
    },

    async restore(req: WorkspaceRequest, res: Response): Promise<Response> {
      const { projectId } = req.params;
      const root = req.config?.projects?.workspace?.root;
      if (!root || !isValidObjectIdString(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      try {
        return send(res, await lifecycle.restore({ actor: actor(req), projectId, root }));
      } catch (error) {
        return failed(res, error);
      }
    },

    async remove(req: WorkspaceRequest, res: Response): Promise<Response> {
      const workspace = req.config?.projects?.workspace;
      if (!workspace) {
        return deleteProject(req, res);
      }
      const { projectId } = req.params;
      if (!isValidObjectIdString(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      try {
        const result = await lifecycle.remove(
          { actor: actor(req), projectId, root: workspace.root },
          workspace.retentionDays,
        );
        return send(res, result);
      } catch (error) {
        return failed(res, error);
      }
    },
  };
}
