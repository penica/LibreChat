import { randomUUID } from 'node:crypto';
import { tool } from '@librechat/agents/langchain/tools';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type {
  ChatProjectMethods,
  ProjectWorkspaceMethods,
  WorkspaceReviewMethods,
} from '@librechat/data-schemas';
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
const encoding: Properties[string] = { type: 'string', enum: ['utf8', 'base64'] };

const definitions: Definition[] = [
  {
    name: 'project_workspace_list',
    description: 'List files and folders in this project’s live server workspace.',
    properties: { path },
    required: [],
  },
  {
    name: 'project_workspace_read',
    description: 'Read a live file from this project’s server workspace.',
    properties: { path, encoding },
    required: ['path'],
  },
  {
    name: 'project_workspace_mkdir',
    description: 'Create a new folder in this project’s server workspace.',
    properties: { path },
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
    name: 'project_workspace_write',
    description:
      'Create a new file or replace an existing file in this project’s server workspace.',
    properties: {
      path,
      encoding,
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

type Storage = Pick<ChatProjectMethods, 'getChatProject'> &
  Pick<ProjectWorkspaceMethods, 'getProjectWorkspace'> &
  Pick<WorkspaceReviewMethods, 'saveWorkspaceDeletionReview'> & {
    canUseProjects: () => Promise<boolean>;
    getConvo: (
      user: string,
      id: string,
    ) => Promise<{ user?: string; tenantId?: string | null; chatProjectId?: string | null } | null>;
  };

export async function createProjectWorkspaceToolset(scope: Scope, storage: Storage) {
  const { root, user, tenantId, projectId, conversationId, limits } = scope;
  const key = workspaceRootKey(root);
  let allowProvisional = scope.newConversation === true;

  async function authorized() {
    if (!(await storage.canUseProjects())) return null;
    const project = await storage.getChatProject(user, projectId);
    if (!project || project.user !== user || (project.tenantId || null) !== tenantId) return null;
    const claim = await storage.getProjectWorkspace(key, { tenantId, projectId });
    return claim?.state.phase === 'active'
      ? { path: claim.path, identity: claim.state.identity }
      : null;
  }

  if (!(await authorized())) return null;

  const advertised = definitions.map(({ name, description, properties, required }): LCTool => ({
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
  }));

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
                    const files = workspaceFiles(directory, limits);
                    if (invocation?.signal?.aborted) return 'Project workspace unavailable.';
                    if (definition.name === 'project_workspace_list') {
                      const listed = await files.list(input.path);
                      return listed.ok ? JSON.stringify(listed.value) : listed.code;
                    }
                    if (typeof input.path !== 'string' || Buffer.byteLength(input.path) > 4000) {
                      return 'INVALID_PATH';
                    }
                    if (definition.name === 'project_workspace_request_delete') {
                      const preview = await files.previewDeletion(input.path);
                      if (!preview.ok) return preview.code;
                      await storage.saveWorkspaceDeletionReview({
                        user,
                        tenantId,
                        projectId,
                        conversationId,
                        rootKey: key,
                        requestId: randomUUID(),
                        path: input.path,
                        ...preview.value,
                        expiresAt: new Date(Date.now() + scope.deletionReviewTtlMs),
                      });
                      return 'Deletion has not run. Ask the user to review the request in the project’s Pending deletions panel.';
                    }
                    if (definition.name === 'project_workspace_mkdir') {
                      const created = await files.createDirectory(input.path);
                      return created.ok ? JSON.stringify(created.value) : created.code;
                    }
                    if (definition.name === 'project_workspace_read') {
                      const read = await files.read(input.path);
                      return read.ok ? read.value.toString(input.encoding ?? 'utf8') : read.code;
                    }
                    if (
                      typeof input.content !== 'string' ||
                      (input.mode !== 'create' && input.mode !== 'replace')
                    ) {
                      return 'Invalid workspace write.';
                    }
                    if (input.content.length > limits.bytes * 2) return 'TOO_LARGE';
                    const written = await files.write(
                      input.path,
                      Buffer.from(input.content, input.encoding ?? 'utf8'),
                      input.mode,
                    );
                    return written.ok ? JSON.stringify(written.value) : written.code;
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
