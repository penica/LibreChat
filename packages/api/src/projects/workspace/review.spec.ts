import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PendingWorkspaceDeletion } from '@librechat/data-schemas';
import { workspaceRootKey } from './attachment';
import { withWorkspace } from './directory';
import { workspaceFiles } from './files';
import { createWorkspaceDeletionReviews } from './review';

const scope = { user: 'alice', tenantId: 'tenant', projectId: 'project' };
const conversationId = 'chat';
const linux = process.platform === 'linux' ? describe : describe.skip;

linux('project workspace deletion review', () => {
  let root: string;
  let request: PendingWorkspaceDeletion;
  let identity: { device: string; inode: string; birth: string };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'librechat-delete-review-'));
    await mkdir(join(root, 'docs'));
    await writeFile(join(root, 'docs/notes'), 'original');
    const data = await stat(join(root, 'docs'), { bigint: true });
    identity = {
      device: String(data.dev),
      inode: String(data.ino),
      birth: String(data.birthtimeNs),
    };
    const plan = await withWorkspace(root, 'docs', { expected: identity }, (directory) =>
      workspaceFiles(directory, { bytes: 32, entries: 4 }).previewDeletion('notes'),
    );
    if (!plan.ok || !plan.value.ok) throw new Error('Deletion preview failed');
    request = {
      ...scope,
      conversationId,
      requestId: 'request',
      rootKey: workspaceRootKey(root),
      path: 'notes',
      ...plan.value.value,
      expiresAt: new Date('2026-01-02'),
    };
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  function setup() {
    const db = {
      getWorkspaceProjectAccess: jest
        .fn()
        .mockImplementation(async (_user, tenant) => (tenant === scope.tenantId ? 'owner' : null)),
      getProjectWorkspace: jest.fn().mockResolvedValue({
        path: 'docs',
        state: { phase: 'active', identity, origin: 'created' },
      }),
      getConvo: jest.fn().mockResolvedValue({ ...scope, chatProjectId: scope.projectId }),
      saveWorkspaceDeletionReview: jest.fn(),
      listWorkspaceDeletionReviews: jest.fn(),
      consumeWorkspaceDeletionReview: jest
        .fn()
        .mockResolvedValueOnce(request)
        .mockResolvedValue(null),
    };
    return {
      db,
      reviews: createWorkspaceDeletionReviews(db),
      settings: { root, maxToolFileBytes: 32, maxToolEntries: 4 },
    };
  }

  it('only removes the exact target following approval and rejects a replay', async () => {
    const { reviews, settings } = setup();
    await expect(reviews.decide(scope, settings, request.requestId, true)).resolves.toBe('removed');
    await expect(reviews.decide(scope, settings, request.requestId, true)).resolves.toBe(
      'unavailable',
    );
    await expect(readFile(join(root, 'docs/notes'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves the file when denied or edited after the request', async () => {
    const first = setup();
    await expect(
      first.reviews.decide(scope, first.settings, request.requestId, false),
    ).resolves.toBe('denied');
    await writeFile(join(root, 'docs/notes'), 'edited');
    const second = setup();
    await expect(
      second.reviews.decide(scope, second.settings, request.requestId, true),
    ).resolves.toBe('changed');
    await expect(readFile(join(root, 'docs/notes'), 'utf8')).resolves.toBe('edited');
  });

  it('refuses another tenant or a conversation that no longer belongs to the project', async () => {
    const { reviews, settings, db } = setup();
    await expect(
      reviews.decide({ ...scope, tenantId: 'foreign' }, settings, request.requestId, true),
    ).resolves.toBe('unavailable');
    expect(db.consumeWorkspaceDeletionReview).not.toHaveBeenCalled();
    db.getConvo.mockResolvedValueOnce({ ...scope, chatProjectId: 'other' });
    await expect(reviews.decide(scope, settings, request.requestId, true)).resolves.toBe(
      'unavailable',
    );
    await expect(readFile(join(root, 'docs/notes'), 'utf8')).resolves.toBe('original');
  });
});
