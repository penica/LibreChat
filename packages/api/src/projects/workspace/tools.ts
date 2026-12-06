import { randomUUID } from 'node:crypto';
import { tool } from '@librechat/agents/langchain/tools';
import type {
  ChatProjectMethods,
  ProjectWorkspaceMethods,
  WorkspaceReviewMethods,
  WorkspaceTemporaryMethods,
} from '@librechat/data-schemas';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import { inWorkspaceTemporary } from './temporary';
import { workspaceRootKey } from './attachment';
import { withWorkspace } from './directory';
import { workspaceFiles } from './files';

type Parameters = NonNullable<LCTool['parameters']>;
type Properties = NonNullable<Parameters['properties']>;
type Definition = {
  name: string;
  description: string;
  properties: Properties;
  required: string[];
};

const path: Properties[string] = {
  type: 'string',
  description: 'Slash-separated path relative to the project folder.',
};
const space: Properties[string] = {
  type: 'string',
  enum: ['workspace', 'temporary'],
  description: 'Use temporary only for items explicitly owned by this chat.',
};
const encoding: Properties[string] = { type: 'string', enum: ['utf8', 'base64'] };

const definitions: Definition[] = [
  {
    name: 'project_workspace_list',
    description: 'List files and folders in this project’s live server workspace.',
    properties: { path, space },
    required: [],
  },
  {
    name: 'project_workspace_read',
    description: 'Read a live file from this project’s server workspace.',
    properties: { path, encoding, space },
    required: ['path'],
  },
  {
    name: 'project_workspace_mkdir',
    description: 'Create a new folder in the workspace or this chat’s temporary area.',
    properties: { path, space },
    required: ['path'],
  },
  {
    name: 'project_workspace_request_delete',
    description:
      'Ask the user to confirm removal of a workspace file or folder in the project’s Pending deletions panel. A request does not delete anything.',
    properties: { path },
    required: ['path'],
  },
  {
    name: 'project_workspace_delete_temporary',
    description:
      'Clean up a file or empty folder explicitly created by this chat in its private temporary area. Permanently stored workspace files require a deletion request instead.',
    properties: { path },
    required: ['path'],
  },
  {
    name: 'project_workspace_write',
    description:
      'Create a new file or replace an existing file in this project’s server workspace.',
    properties: {
      path,
      encoding,
      space,
      mode: { type: 'string', enum: ['create', 'replace'] },
      content: { type: 'string' },
    },
    required: ['path', 'mode', 'content'],
  },
];

const names = new Set<string>(definitions.map(({ name }) => name));

export const isProjectWorkspaceTool = (name: string): boolean => names.has(name);

type Scope = {
  root: string;
  user: string;
  tenantId: string | null;
  projectId: string;
  conversationId: string;
  /** New conversations can run before their first database write. */
  newConversation?: boolean;
  limits: { bytes: number; entries: number };
  deletionReviewTtlMs: number;
};

type Storage = Pick<ChatProjectMethods, 'getWorkspaceProjectAccess'> &
  Pick<ProjectWorkspaceMethods, 'getProjectWorkspace'> &
  Pick<WorkspaceReviewMethods, 'saveWorkspaceDeletionReview'> &
  WorkspaceTemporaryMethods & {
    canUseProjects: () => Promise<boolean>;
    getConvo: (
      user: string,
      id: string,
    ) => Promise<{ user?: string; tenantId?: string | null; chatProjectId?: string | null } | null>;
  };

type Toolset = {
  definitions: LCTool[];
  load: (names: readonly string[], registry?: LCToolRegistry) => DynamicStructuredTool[];
};

export async function createProjectWorkspaceToolset(
  scope: Scope,
  storage: Storage,
): Promise<Toolset | null> {
  const { root, user, tenantId, projectId, conversationId, limits } = scope;
  const key = workspaceRootKey(root);
  let allowProvisional = scope.newConversation === true;

  async function authorized() {
    if (!(await storage.canUseProjects())) return null;
    if (!(await storage.getWorkspaceProjectAccess(user, tenantId, projectId))) return null;
    const claim = await storage.getProjectWorkspace(key, { tenantId, projectId });
    return claim?.state.phase === 'active'
      ? { path: claim.path, identity: claim.state.identity }
      : null;
  }

  if (!(await authorized())) return null;

  const advertised = definitions.map(
    ({ name, description, properties, required }): LCTool => ({
      name,
      description,
      toolType: 'builtin',
      allowed_callers: ['direct'],
      parameters: {
        type: 'object',
        properties,
        required: [...required],
        additionalProperties: false,
      },
    }),
  );

  const load = (requested: readonly string[], registry?: LCToolRegistry): DynamicStructuredTool[] =>
    advertised
      .filter(
        (definition) =>
          requested.includes(definition.name) && registry?.get(definition.name) === definition,
      )
      .map(
        (definition) =>
          tool(
            async (
              input: {
                path?: string;
                encoding?: 'utf8' | 'base64';
                content?: string;
                mode?: 'create' | 'replace';
                space?: 'workspace' | 'temporary';
              },
              invocation,
            ) => {
              try {
                const claim = await authorized();
                if (!claim || invocation?.signal?.aborted) return 'Project workspace unavailable.';
                const conversation = await storage.getConvo(user, conversationId);
                if (conversation) {
                  allowProvisional = false;
                  if (
                    conversation.user !== user ||
                    (conversation.tenantId || null) !== tenantId ||
                    conversation.chatProjectId !== projectId
                  ) {
                    return 'Project workspace unavailable.';
                  }
                } else if (!allowProvisional) {
                  return 'Project workspace unavailable.';
                }
                const value = await withWorkspace(
                  root,
                  claim.path,
                  { expected: claim.identity },
                  async (directory) => {
                    const operation = definition.name;
                    const temporary =
                      operation === 'project_workspace_delete_temporary' ||
                      (operation !== 'project_workspace_request_delete' &&
                        input.space === 'temporary');
                    const tempScope = { rootKey: key, user, tenantId, projectId, conversationId };
                    const execute = async (target: typeof directory) => {
                      const files = workspaceFiles(target, limits);
                      if (invocation?.signal?.aborted) return 'Project workspace unavailable.';
                      if (operation === 'project_workspace_list') {
                        const listed = await files.list(input.path);
                        return listed.ok ? JSON.stringify(listed.value) : listed.code;
                      }
                      const path = input.path;
                      if (typeof path !== 'string' || Buffer.byteLength(path) > 4000) {
                        return 'INVALID_PATH';
                      }
                      if (operation === 'project_workspace_request_delete') {
                        const preview = await files.previewDeletion(path);
                        if (!preview.ok) return preview.code;
                        await storage.saveWorkspaceDeletionReview({
                          ...tempScope,
                          requestId: randomUUID(),
                          path,
                          ...preview.value,
                          expiresAt: new Date(Date.now() + scope.deletionReviewTtlMs),
                        });
                        return 'Deletion has not run. Ask the user to review the request in the project’s Pending deletions panel.';
                      }
                      if (operation === 'project_workspace_delete_temporary') {
                        const item = await storage.getTemporaryWorkspaceItem(tempScope, path);
                        if (!item) return 'NOT_FOUND';
                        const removed = await files.removeTemporary(path, item);
                        if (!removed.ok) return removed.code;
                        await storage.forgetTemporaryWorkspaceItem(tempScope, path, item);
                        return JSON.stringify(removed.value);
                      }
                      if (operation === 'project_workspace_mkdir') {
                        const created = await files.createDirectory(path);
                        if (!created.ok) return created.code;
                        if (temporary) {
                          const item = await files.inspectTemporary(path);
                          if (!item.ok || item.value.kind !== 'directory') return 'UNAVAILABLE';
                          await storage.saveTemporaryWorkspaceItem(tempScope, path, item.value);
                        }
                        return JSON.stringify(created.value);
                      }
                      if (operation === 'project_workspace_read') {
                        const read = await files.read(path);
                        return read.ok ? read.value.toString(input.encoding ?? 'utf8') : read.code;
                      }
                      if (
                        typeof input.content !== 'string' ||
                        (input.mode !== 'create' && input.mode !== 'replace')
                      ) {
                        return 'Invalid workspace write.';
                      }
                      if (input.content.length > limits.bytes * 2) return 'TOO_LARGE';
                      const item =
                        temporary && input.mode === 'replace'
                          ? await storage.getTemporaryWorkspaceItem(tempScope, path)
                          : null;
                      if (temporary && input.mode === 'replace' && item?.kind !== 'file') {
                        return 'NOT_FOUND';
                      }
                      const written = await files.write(
                        path,
                        Buffer.from(input.content, input.encoding ?? 'utf8'),
                        input.mode,
                        temporary ? { expected: item?.identity } : undefined,
                      );
                      if (!written.ok) return written.code;
                      if (temporary && written.value.identity) {
                        await storage.saveTemporaryWorkspaceItem(tempScope, path, {
                          identity: written.value.identity,
                          kind: 'file',
                        });
                      }
                      return JSON.stringify({ bytes: written.value.bytes });
                    };
                    if (!temporary) return execute(directory);
                    return (
                      (await inWorkspaceTemporary(
                        directory,
                        tempScope,
                        operation === 'project_workspace_mkdir' ||
                          operation === 'project_workspace_write',
                        execute,
                      )) ?? 'NOT_FOUND'
                    );
                  },
                );
                return value.ok ? value.value : 'Project workspace unavailable.';
              } catch {
                return 'Project workspace unavailable.';
              }
            },
            {
              name: definition.name,
              description: definition.description,
              schema: structuredClone(definition.parameters),
            },
          ) as unknown as DynamicStructuredTool,
      );

  return { definitions: advertised, load };
}
