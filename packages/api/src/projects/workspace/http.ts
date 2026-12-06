import { logger, isValidObjectIdString } from '@librechat/data-schemas';
import type { AppConfig, ChatProjectMethods } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import { workspaceRootKey, createWorkspaceAttachments } from './attachment';
import { createWorkspaceDeletionReviews } from './review';
import { createWorkspaceMembership } from './membership';
import { createWorkspaceLifecycle } from './lifecycle';
import { getSafeErrorMetadata } from '~/utils/errors';
import { browseWorkspaceFolders } from './browse';

type Storage = Parameters<typeof createWorkspaceAttachments>[0] &
  Parameters<typeof createWorkspaceLifecycle>[0] &
  Pick<ChatProjectMethods, 'listRecoverableWorkspaceProjects'> &
  Parameters<typeof createWorkspaceDeletionReviews>[0] &
  Parameters<typeof createWorkspaceMembership>[0] &
  Parameters<typeof browseWorkspaceFolders>[0];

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

function validId(value: unknown): value is string {
  return typeof value === 'string' && isValidObjectIdString(value);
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
  const review = createWorkspaceDeletionReviews(storage);
  const membership = createWorkspaceMembership(storage);

  function memberScope(req: WorkspaceRequest) {
    const current = actor(req);
    const projectId = req.params.projectId;
    const root = req.config?.projects?.workspace?.root;
    return current.id && root && validId(projectId)
      ? { actor: current.id, tenantId: current.tenantId || null, projectId, root }
      : null;
  }

  return {
    async browse(req: WorkspaceRequest, res: Response): Promise<Response> {
      const settings = req.config?.projects?.workspace;
      if (!actor(req).id || !settings?.browseEnabled) {
        return send(res, { ok: false, code: 'DISABLED' });
      }
      const { path = '', cursor } = req.query;
      if (typeof path !== 'string' || (cursor !== undefined && typeof cursor !== 'string')) {
        return send(res, { ok: false, code: 'INVALID_PATH' });
      }
      try {
        return send(
          res,
          await browseWorkspaceFolders(
            storage,
            settings.root,
            path,
            cursor,
            settings.browsePageSize ?? 50,
          ),
        );
      } catch (error) {
        return failed(res, error);
      }
    },

    async listShared(req: WorkspaceRequest, res: Response): Promise<Response> {
      const current = actor(req);
      const cursor = req.query.cursor;
      if (!req.config?.projects?.workspace || !current.id) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      if (cursor !== undefined && (typeof cursor !== 'string' || !validId(cursor))) {
        return send(res, { ok: false, code: 'INVALID_PATH' });
      }
      try {
        return send(res, {
          ok: true,
          value: await membership.shared(current.id, current.tenantId || null, cursor),
        });
      } catch (error) {
        return failed(res, error);
      }
    },

    async listMembers(req: WorkspaceRequest, res: Response): Promise<Response> {
      const scope = memberScope(req);
      if (!scope) return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      try {
        const members = await membership.list(scope);
        return members
          ? send(res, { ok: true, value: { members } })
          : send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      } catch (error) {
        return failed(res, error);
      }
    },

    async addMember(req: WorkspaceRequest, res: Response): Promise<Response> {
      const scope = memberScope(req);
      const settings = req.config?.projects?.workspace;
      if (!scope || !settings) return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      const value = req.body?.email;
      if (
        typeof value !== 'string' ||
        value.length > 254 ||
        !/^[^\s@]+@[^\s@]+$/.test(value.trim())
      ) {
        return send(res, { ok: false, code: 'INVALID_PATH' });
      }
      try {
        const added = await membership.add(scope, value.trim(), settings.maxCollaborators);
        if (added === null) return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
        if (!added) return send(res, { ok: false, code: 'CONFLICT' });
        return send(res, { ok: true, value: { added: true } }, 201);
      } catch (error) {
        return failed(res, error);
      }
    },

    async removeMember(req: WorkspaceRequest, res: Response): Promise<Response> {
      const scope = memberScope(req);
      const { memberId } = req.params;
      if (!scope || !validId(memberId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      try {
        const removed = await membership.remove(scope, memberId);
        return removed
          ? send(res, { ok: true, value: { removed: true } })
          : send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      } catch (error) {
        return failed(res, error);
      }
    },

    async listReviews(req: WorkspaceRequest, res: Response): Promise<Response> {
      const current = actor(req);
      const projectId = req.params.projectId;
      const settings = req.config?.projects?.workspace;
      if (!current.id || !settings || !validId(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      try {
        const value = await review.list(
          { user: current.id, tenantId: current.tenantId || null, projectId },
          settings,
        );
        return value
          ? send(res, { ok: true, value: { reviews: value } })
          : send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      } catch (error) {
        return failed(res, error);
      }
    },

    async decideReview(req: WorkspaceRequest, res: Response): Promise<Response> {
      const current = actor(req);
      const { projectId, requestId } = req.params;
      const settings = req.config?.projects?.workspace;
      if (!current.id || !settings || !validId(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      if (
        typeof req.body?.approved !== 'boolean' ||
        typeof requestId !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(requestId)
      ) {
        return send(res, { ok: false, code: 'INVALID_PATH' });
      }
      try {
        const outcome = await review.decide(
          { user: current.id, tenantId: current.tenantId || null, projectId },
          settings,
          requestId,
          req.body.approved,
        );
        if (outcome === 'unavailable') return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
        if (outcome === 'changed') return send(res, { ok: false, code: 'CONFLICT' });
        return send(res, { ok: true, value: { outcome } });
      } catch (error) {
        return failed(res, error);
      }
    },

    async listDeleted(req: WorkspaceRequest, res: Response): Promise<Response> {
      const current = actor(req);
      if (!req.config?.projects?.workspace || !current.id) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      const cursor = req.query.cursor;
      if (cursor !== undefined && (typeof cursor !== 'string' || !validId(cursor))) {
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
      if (!validId(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      try {
        const root = req.config?.projects?.workspace?.root;
        const current = actor(req);
        const result = await attachment.get(root, current, projectId);
        if (!result.ok && root && result.code === 'PROJECT_NOT_FOUND') {
          const tenantId = current.tenantId || null;
          if (
            (await storage.getWorkspaceProjectAccess(current.id, tenantId, projectId)) ===
            'collaborator'
          ) {
            const claim = await storage.getProjectWorkspace(workspaceRootKey(root), {
              projectId,
              tenantId,
            });
            if (claim?.state.phase === 'active') {
              return send(res, {
                ok: true,
                value: {
                  workspace: { path: claim.path, origin: claim.state.origin },
                  collaborator: true,
                },
              });
            }
          }
        }
        return send(res, result.ok ? { ok: true, value: { workspace: result.value } } : result);
      } catch (error) {
        return failed(res, error);
      }
    },

    async attach(req: WorkspaceRequest, res: Response): Promise<Response> {
      const { projectId } = req.params;
      const settings = req.config?.projects?.workspace;
      const root = settings?.root;
      if (!root || !validId(projectId)) {
        return send(res, { ok: false, code: 'PROJECT_NOT_FOUND' });
      }
      const { path, intent, selection } = req.body ?? {};
      if (
        typeof path !== 'string' ||
        Buffer.byteLength(path) > 4000 ||
        (intent !== undefined && intent !== 'link' && intent !== 'create') ||
        (selection !== undefined &&
          (intent !== 'link' || typeof selection !== 'string' || !/^[a-f0-9]{64}$/.test(selection)))
      ) {
        return send(res, { ok: false, code: 'INVALID_PATH' });
      }
      if (intent !== undefined && !settings?.browseEnabled) {
        return send(res, { ok: false, code: 'DISABLED' });
      }
      try {
        const result = await attachment.attach(
          root,
          actor(req),
          projectId,
          path,
          intent,
          selection,
        );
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
      if (!root || !validId(projectId)) {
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
      if (!validId(projectId)) {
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
