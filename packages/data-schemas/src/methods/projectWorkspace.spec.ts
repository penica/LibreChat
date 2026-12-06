import { Mongoose } from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createWorkspaceTemporaryMethods } from './workspaceTemporary';
import { createProjectWorkspaceMethods } from './projectWorkspace';
import { createWorkspaceReviewMethods } from './workspaceReview';

const folder = { origin: 'created' as const, identity: { device: '1', inode: '7' } };
const project = { projectId: 'owner-project', tenantId: 'tenant-a' };
const other = { projectId: 'other-project', tenantId: 'tenant-b' };
const root = 'workspace-root';
const now = new Date('2026-01-01');
const expiry = new Date('2026-01-31');
const lease = new Date('2026-02-01');
const retry = new Date('2026-02-02');

describe('project workspace registry', () => {
  const mongoose = new Mongoose();
  const methods = createProjectWorkspaceMethods(mongoose);
  let mongo: MongoMemoryServer | undefined;

  beforeAll(async () => {
    let uri = process.env.LC_WORKSPACE_TEST_MONGO_URI;
    if (!uri) {
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      mongo = await MongoMemoryServer.create();
      uri = mongo.getUri();
    }
    await mongoose.connect(uri, { dbName: `lc_workspace_test_${process.pid}` });
  }, 60_000);

  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });

  async function attach() {
    expect(await methods.reserveProjectWorkspace(root, project, 'docs', 'reservation')).toBe(true);
    expect(await methods.activateProjectWorkspace(root, project, 'reservation', folder)).toBe(true);
  }

  it('prevents concurrent overlapping claims across tenants', async () => {
    const results = await Promise.all([
      methods.reserveProjectWorkspace(root, project, 'docs', 'first'),
      methods.reserveProjectWorkspace(root, other, 'docs/nested', 'second'),
    ]);
    expect(results.sort()).toEqual([false, true]);
  });

  it('serializes competing writes when the root registry already exists', async () => {
    await attach();
    const results = await Promise.all([
      methods.reserveProjectWorkspace(root, other, 'src', 'first'),
      methods.reserveProjectWorkspace(
        root,
        { ...other, projectId: 'third-project' },
        'src/nested',
        'second',
      ),
    ]);
    expect(results.sort()).toEqual([false, true]);
  });

  it('allows a sibling with the same prefix and scopes lookup by tenant', async () => {
    await attach();
    expect(await methods.reserveProjectWorkspace(root, other, 'docs-2', 'other')).toBe(true);
    await expect(
      methods.getProjectWorkspace(root, { ...project, tenantId: other.tenantId }),
    ).resolves.toBeNull();
  });

  it('only lets the holder activate or release a reservation', async () => {
    await methods.reserveProjectWorkspace(root, project, 'docs', 'first');
    expect(await methods.activateProjectWorkspace(root, project, 'stale', folder)).toBe(false);
    expect(await methods.releaseProjectWorkspaceReservation(root, project, 'stale')).toBe(false);
    expect(await methods.releaseProjectWorkspaceReservation(root, project, 'first')).toBe(true);
    expect(await methods.reserveProjectWorkspace(root, other, 'docs', 'other')).toBe(true);
  });

  it('holds a deleted workspace for restore and cancels its purge after restore', async () => {
    await attach();
    expect(await methods.scheduleProjectWorkspaceDeletion(root, project, expiry)).toBe(true);
    expect(await methods.reserveProjectWorkspace(root, other, 'docs', 'other')).toBe(false);
    expect(await methods.beginProjectWorkspacePurge(root, project, now, lease, 'early')).toBe(
      false,
    );
    expect(await methods.restoreProjectWorkspace(root, project, now)).toBe(true);
    expect(await methods.beginProjectWorkspacePurge(root, project, expiry, lease, 'old')).toBe(
      false,
    );
    await expect(methods.getProjectWorkspace(root, project)).resolves.toMatchObject({
      state: { phase: 'active', ...folder },
    });
  });

  it('retries an expired purge lease without releasing the path early', async () => {
    await attach();
    await methods.scheduleProjectWorkspaceDeletion(root, project, expiry);
    expect(await methods.restoreProjectWorkspace(root, project, expiry)).toBe(false);
    expect(await methods.beginProjectWorkspacePurge(root, project, expiry, lease, 'first')).toBe(
      'remove',
    );
    expect(await methods.beginProjectWorkspacePurge(root, project, expiry, lease, 'other')).toBe(
      false,
    );
    expect(await methods.reserveProjectWorkspace(root, other, 'docs', 'other')).toBe(false);
    expect(await methods.beginProjectWorkspacePurge(root, project, lease, retry, 'retry')).toBe(
      'remove',
    );
    expect(await methods.finishProjectWorkspacePurge(root, project, 'first')).toBe(false);
    expect(await methods.finishProjectWorkspacePurge(root, project, 'retry')).toBe(true);
    expect(await methods.reserveProjectWorkspace(root, other, 'docs', 'other')).toBe(true);
  });

  it('reads legacy claims and persists one folder with independent references on the next write', async () => {
    const collection = mongoose.connection.db!.collection<{ _id: string; [key: string]: unknown }>(
      'projectworkspaces',
    );
    await collection.insertOne({
      _id: root,
      revision: 1,
      claims: [{ ...project, path: 'docs', state: { phase: 'active', ...folder } }],
    });
    await expect(methods.getProjectWorkspace(root, project)).resolves.toMatchObject({
      state: folder,
    });
    await expect(
      methods.listSelectableWorkspacePaths(root, ['docs', 'docs/child', 'src']),
    ).resolves.toEqual([true, false, true]);
    await methods.reserveProjectWorkspace(root, other, 'docs', 'shared', true);
    await methods.activateProjectWorkspace(root, other, 'shared', { ...folder, origin: 'linked' });
    const row = await collection.findOne({ _id: root });
    expect(row?.claims).toBeUndefined();
    expect(row?.folders).toEqual([
      {
        path: 'docs',
        metadata: folder,
        references: [
          { ...project, state: { phase: 'active' } },
          { ...other, state: { phase: 'active' } },
        ],
      },
    ]);
  });

  it('shares one managed folder and elects exactly one physical purge for competing expiries', async () => {
    await attach();
    await expect(
      methods.reserveProjectWorkspace(root, other, 'docs', 'shared', true),
    ).resolves.toBe(true);
    await expect(
      methods.activateProjectWorkspace(root, other, 'shared', { ...folder, origin: 'linked' }),
    ).resolves.toBe(true);
    await expect(methods.getProjectWorkspace(root, other)).resolves.toMatchObject({
      state: folder,
    });
    await methods.scheduleProjectWorkspaceDeletion(root, project, expiry);
    await methods.scheduleProjectWorkspaceDeletion(root, other, expiry);
    const actions = await Promise.all([
      methods.beginProjectWorkspacePurge(root, project, expiry, lease, 'one'),
      methods.beginProjectWorkspacePurge(root, other, expiry, lease, 'two'),
    ]);
    expect(actions.sort()).toEqual(['detach', 'remove']);
    await expect(
      methods.reserveProjectWorkspace(root, { ...project, projectId: 'new' }, 'docs', 'new', true),
    ).resolves.toBe(false);
  });

  it('never removes a shared folder still referenced by an active project', async () => {
    await attach();
    await methods.reserveProjectWorkspace(root, other, 'docs', 'shared', true);
    await methods.activateProjectWorkspace(root, other, 'shared', { ...folder, origin: 'linked' });
    await methods.scheduleProjectWorkspaceDeletion(root, project, expiry);
    await expect(
      methods.beginProjectWorkspacePurge(root, project, expiry, lease, 'one'),
    ).resolves.toBe('detach');
    await methods.finishProjectWorkspacePurge(root, project, 'one');
    await expect(methods.getProjectWorkspace(root, other)).resolves.toMatchObject({
      state: folder,
    });
    await methods.scheduleProjectWorkspaceDeletion(root, other, expiry);
    await expect(
      methods.beginProjectWorkspacePurge(root, other, expiry, lease, 'two'),
    ).resolves.toBe('remove');
  });

  it('scopes, expires, supersedes and consumes delete reviews exactly once', async () => {
    const review = createWorkspaceReviewMethods(mongoose);
    const owner = { user: 'alice', ...project };
    const request = {
      ...owner,
      requestId: 'first',
      rootKey: root,
      conversationId: 'chat',
      path: 'docs/test',
      digest: 'digest',
      entries: 1,
      expiresAt: new Date(Date.now() + 60_000),
    };
    await review.saveWorkspaceDeletionReview(request);
    await review.saveWorkspaceDeletionReview({ ...request, requestId: 'second' });
    expect(await review.consumeWorkspaceDeletionReview(owner, root, 'first', now)).toBeNull();
    expect(
      await review.consumeWorkspaceDeletionReview({ ...owner, user: 'other' }, root, 'second', now),
    ).toBeNull();
    expect(
      await review.consumeWorkspaceDeletionReview(owner, root, 'second', request.expiresAt),
    ).toBeNull();
    const publicRows = await review.listWorkspaceDeletionReviews(owner, root, now, 10);
    expect(publicRows).toEqual([
      {
        requestId: 'second',
        path: 'docs/test',
        entries: 1,
        expiresAt: request.expiresAt,
        conversationId: 'chat',
      },
    ]);
    const results = await Promise.all([
      review.consumeWorkspaceDeletionReview(owner, root, 'second', now),
      review.consumeWorkspaceDeletionReview(owner, root, 'second', now),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('scopes temporary ownership proofs to the original chat and identity', async () => {
    const temporary = createWorkspaceTemporaryMethods(mongoose);
    const owner = { user: 'alice', rootKey: root, conversationId: 'original', ...project };
    const item = { identity: '1:2:3', kind: 'file' as const };
    await temporary.saveTemporaryWorkspaceItem(owner, 'scratch/notes', item);
    await expect(
      temporary.getTemporaryWorkspaceItem({ ...owner, conversationId: 'other' }, 'scratch/notes'),
    ).resolves.toBeNull();
    await temporary.forgetTemporaryWorkspaceItem(owner, 'scratch/notes', {
      ...item,
      identity: 'wrong',
    });
    await expect(temporary.getTemporaryWorkspaceItem(owner, 'scratch/notes')).resolves.toEqual(
      item,
    );
    await temporary.forgetTemporaryWorkspaceItem(owner, 'scratch/notes', item);
    await expect(temporary.getTemporaryWorkspaceItem(owner, 'scratch/notes')).resolves.toBeNull();
  });
});
