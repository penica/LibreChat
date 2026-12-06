import mongoose from 'mongoose';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMethods, createModels } from '@librechat/data-schemas';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createWorkspaceAttachments } from './attachment';
import { createWorkspaceDeletionReviews } from './review';
import { createWorkspaceMembership } from './membership';
import { createProjectWorkspaceToolset } from './tools';
import { createWorkspaceLifecycle } from './lifecycle';
import { createWorkspaceCleanup } from './worker';

const linux = process.platform === 'linux' ? describe : describe.skip;
const owner = '507f1f77bcf86cd799439011';
const collaborator = '507f1f77bcf86cd799439012';
const outsider = '507f1f77bcf86cd799439013';
const email = 'collaborator@example.test';
const time = new Date('2026-03-01T12:00:00Z');

linux('server-side project workspace lifecycle', () => {
  let db: ReturnType<typeof createMethods>;
  let mongo: MongoMemoryServer | undefined;
  let root: string;

  beforeAll(async () => {
    let uri = process.env.LC_WORKSPACE_TEST_MONGO_URI;
    if (!uri) {
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      mongo = await MongoMemoryServer.create();
      uri = mongo.getUri();
    }
    await mongoose.connect(uri, { dbName: `lc_workspace_workflow_${process.pid}` });
    createModels(mongoose);
    db = createMethods(mongoose);
    root = await mkdtemp(join(tmpdir(), 'librechat-workspace-workflow-'));
  }, 60_000);

  afterAll(async () => {
    if (root) await rm(root, { force: true, recursive: true });
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
    await mongo?.stop();
  });

  async function seedChat(user: string, conversationId: string, chatProjectId: string) {
    await mongoose.connection.collection('conversations').insertOne({
      user,
      conversationId,
      chatProjectId,
      title: 'Workspace chat',
      endpoint: 'agents',
      createdAt: time,
      updatedAt: time,
    });
  }

  it('shares live files, approves exact deletions and retains only managed folders', async () => {
    const settings = { root, maxToolFileBytes: 64, maxToolEntries: 10 };
    const attachments = createWorkspaceAttachments(db);
    const memberships = createWorkspaceMembership(db);
    const lifecycle = createWorkspaceLifecycle(db);
    const reviews = createWorkspaceDeletionReviews(db);
    const owned = await db.createChatProject(owner, { name: 'Managed workspace' });
    const linked = await db.createChatProject(owner, { name: 'Linked workspace' });
    const projectId = String(owned._id);
    const linkedId = String(linked._id);
    const ownerScope = { projectId, root, actor: { id: owner } };
    const linkedScope = { projectId: linkedId, root, actor: { id: owner } };

    await mkdir(join(root, 'existing'));
    await writeFile(join(root, 'existing', 'keep'), 'linked content');
    await expect(attachments.attach(root, ownerScope.actor, projectId, 'managed')).resolves.toEqual(
      {
        ok: true,
        value: { path: 'managed', origin: 'created' },
      },
    );
    await expect(
      attachments.attach(root, linkedScope.actor, linkedId, 'existing'),
    ).resolves.toEqual({
      ok: true,
      value: { path: 'existing', origin: 'linked' },
    });

    await mongoose.connection.collection('users').insertOne({
      _id: new mongoose.Types.ObjectId(collaborator),
      email,
      name: 'Collaborator',
    });
    const grant = { root, projectId, actor: owner, tenantId: null };
    await expect(memberships.add(grant, email, 20)).resolves.toBe(true);
    await expect(memberships.shared(collaborator, null)).resolves.toMatchObject({
      projects: [{ id: projectId, name: 'Managed workspace' }],
    });

    const conversationId = 'collaborator-chat';
    await seedChat(collaborator, conversationId, projectId);
    await seedChat(owner, 'owner-chat', projectId);
    expect(await db.getConvo(collaborator, 'owner-chat')).toBeNull();

    const callScope = {
      root,
      tenantId: null,
      projectId,
      conversationId,
      limits: { bytes: 64, entries: 10 },
      deletionReviewTtlMs: 60_000,
    };
    const toolStorage = { ...db, canUseProjects: async () => true };
    await expect(
      createProjectWorkspaceToolset({ ...callScope, user: outsider }, toolStorage),
    ).resolves.toBeNull();
    const tools = await createProjectWorkspaceToolset(
      { ...callScope, user: collaborator },
      toolStorage,
    );
    if (!tools) throw new Error('Expected collaborator workspace tools');
    const registry = new Map(tools.definitions.map((definition) => [definition.name, definition]));
    const [write] = tools.load(['project_workspace_write'], registry);
    const [request] = tools.load(['project_workspace_request_delete'], registry);
    const file = join(root, 'managed', 'notes');
    await expect(write.invoke({ path: 'notes', content: 'first', mode: 'create' })).resolves.toBe(
      '{"bytes":5}',
    );
    await expect(request.invoke({ path: 'notes' })).resolves.toMatch('Deletion has not run');
    const reviewer = { projectId, tenantId: null, user: collaborator };
    const pending = await reviews.list(reviewer, settings);
    expect(pending).toHaveLength(1);
    await expect(readFile(file, 'utf8')).resolves.toBe('first');
    await writeFile(file, 'changed on server');
    await expect(reviews.decide(reviewer, settings, pending![0].requestId, true)).resolves.toBe(
      'changed',
    );

    await request.invoke({ path: 'notes' });
    const next = await reviews.list(reviewer, settings);
    await expect(reviews.decide(reviewer, settings, next![0].requestId, true)).resolves.toBe(
      'removed',
    );
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(memberships.remove(grant, collaborator)).resolves.toBe(true);
    await expect(write.invoke({ path: 'private', content: 'no', mode: 'create' })).resolves.toBe(
      'Project workspace unavailable.',
    );

    await expect(db.deleteChatProject(owner, projectId)).rejects.toMatchObject({
      code: 'CHAT_PROJECT_WORKSPACE_BOUND',
    });
    await expect(
      lifecycle.remove({ ...ownerScope, root: join(root, 'changed-root') }, 1, time),
    ).resolves.toEqual({ ok: false, code: 'CONFLICT' });
    await expect(lifecycle.remove(ownerScope, 1, time)).resolves.toMatchObject({ ok: true });
    await expect(db.getChatProject(owner, projectId)).resolves.toBeNull();
    await expect(lifecycle.restore(ownerScope, time)).resolves.toMatchObject({ ok: true });
    await expect(db.getChatProject(owner, projectId)).resolves.toMatchObject({
      name: 'Managed workspace',
    });
    await lifecycle.remove(ownerScope, 1, time);
    await lifecycle.remove(linkedScope, 1, time);

    const errors: unknown[] = [];
    const worker = createWorkspaceCleanup(
      { root, intervalMs: 1000, leaseMs: 60_000, batchSize: 10 },
      db,
      (error) => errors.push(error),
    );
    await worker.run(time);
    await writeFile(join(root, 'managed', 'still-here'), 'retained');
    await worker.run(new Date('2026-03-02T12:00:01Z'));
    expect(errors).toEqual([]);
    await expect(readFile(join(root, 'managed', 'still-here'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(join(root, 'existing', 'keep'), 'utf8')).resolves.toBe('linked content');
    expect((await db.getConvo(collaborator, conversationId))?.chatProjectId).toBeUndefined();
  }, 30_000);

  it('lets two independently owned projects use a managed folder without releasing it early', async () => {
    const attachments = createWorkspaceAttachments(db);
    const lifecycle = createWorkspaceLifecycle(db);
    const first = await db.createChatProject(owner, { name: 'First reference' });
    const second = await db.createChatProject(outsider, { name: 'Second reference' });
    const one = { projectId: String(first._id), root, actor: { id: owner } };
    const two = { projectId: String(second._id), root, actor: { id: outsider } };
    await expect(
      attachments.attach(root, one.actor, one.projectId, 'shared-managed', 'create'),
    ).resolves.toMatchObject({ ok: true, value: { origin: 'created' } });
    await expect(
      attachments.attach(root, two.actor, two.projectId, 'shared-managed', 'link'),
    ).resolves.toMatchObject({ ok: true, value: { origin: 'linked' } });
    const oneChat = 'first-reference-chat';
    const twoChat = 'second-reference-chat';
    await seedChat(owner, oneChat, one.projectId);
    await seedChat(outsider, twoChat, two.projectId);
    const scope = {
      root,
      tenantId: null,
      limits: { bytes: 64, entries: 10 },
      deletionReviewTtlMs: 60_000,
    };
    const storage = { ...db, canUseProjects: async () => true };
    const oneTools = await createProjectWorkspaceToolset(
      { ...scope, user: owner, projectId: one.projectId, conversationId: oneChat },
      storage,
    );
    const twoTools = await createProjectWorkspaceToolset(
      { ...scope, user: outsider, projectId: two.projectId, conversationId: twoChat },
      storage,
    );
    if (!oneTools || !twoTools) throw new Error('Expected tools for both projects');
    const [write] = oneTools.load(
      ['project_workspace_write'],
      new Map(oneTools.definitions.map((definition) => [definition.name, definition])),
    );
    const [list] = twoTools.load(
      ['project_workspace_list'],
      new Map(twoTools.definitions.map((definition) => [definition.name, definition])),
    );
    await expect(
      write.invoke({ path: 'seen-by-both', content: 'shared', mode: 'create' }),
    ).resolves.toBe('{"bytes":6}');
    await expect(list.invoke({})).resolves.toMatch('seen-by-both');
    expect(await db.getConvo(outsider, oneChat)).toBeNull();

    const errors: unknown[] = [];
    const worker = createWorkspaceCleanup(
      { root, intervalMs: 1000, leaseMs: 60_000, batchSize: 10 },
      db,
      (error) => errors.push(error),
    );
    const file = join(root, 'shared-managed', 'seen-by-both');
    const later = new Date('2026-03-02T12:00:01Z');
    await expect(lifecycle.remove(one, 1, time)).resolves.toMatchObject({ ok: true });
    await expect(lifecycle.restore(one, time)).resolves.toMatchObject({ ok: true });
    await expect(lifecycle.remove(one, 1, time)).resolves.toMatchObject({ ok: true });
    await worker.run(later);
    await expect(readFile(file, 'utf8')).resolves.toBe('shared');
    await expect(list.invoke({})).resolves.toMatch('seen-by-both');
    await expect(lifecycle.remove(two, 1, later)).resolves.toMatchObject({ ok: true });
    await worker.run(new Date('2026-03-04T12:00:00Z'));
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(errors).toEqual([]);
  }, 30_000);
});
