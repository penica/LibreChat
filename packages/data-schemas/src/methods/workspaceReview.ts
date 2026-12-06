import { createHash } from 'node:crypto';
import type { Mongoose } from 'mongoose';

type ReviewOwner = { user: string; tenantId: string | null; projectId: string };

export type PendingWorkspaceDeletion = ReviewOwner & {
  requestId: string;
  rootKey: string;
  conversationId: string;
  path: string;
  digest: string;
  entries: number;
  expiresAt: Date;
};

type ReviewRow = PendingWorkspaceDeletion & { _id: string };

function rowId(input: PendingWorkspaceDeletion) {
  return createHash('sha256')
    .update(JSON.stringify([input.user, input.tenantId, input.projectId, input.conversationId]))
    .digest('hex');
}

export function createWorkspaceReviewMethods(mongoose: Mongoose) {
  const collection = () =>
    mongoose.connection
      .getClient()
      .db(mongoose.connection.name)
      .collection<ReviewRow>('projectworkspacereviews');

  let indexes: Promise<unknown> | undefined;
  async function ready() {
    indexes ??= Promise.all([
      collection().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      collection().createIndex({ user: 1, tenantId: 1, projectId: 1, rootKey: 1, requestId: 1 }),
    ]).catch((error: unknown) => {
      indexes = undefined;
      throw error;
    });
    await indexes;
  }

  return {
    /** One pending review per user, project and conversation. A newer proposal invalidates the old one. */
    async saveWorkspaceDeletionReview(input: PendingWorkspaceDeletion): Promise<void> {
      await ready();
      const _id = rowId(input);
      const db = collection();
      try {
        await db.replaceOne({ _id }, input, { upsert: true });
      } catch (error) {
        if ((error as { code?: number } | null)?.code !== 11000) throw error;
        await db.replaceOne({ _id }, input);
      }
    },

    async listWorkspaceDeletionReviews(
      owner: ReviewOwner,
      rootKey: string,
      now: Date,
      limit: number,
    ): Promise<
      Pick<
        PendingWorkspaceDeletion,
        'requestId' | 'path' | 'entries' | 'expiresAt' | 'conversationId'
      >[]
    > {
      const rows = await collection()
        .find({ ...owner, rootKey, expiresAt: { $gt: now } })
        .sort({ expiresAt: 1 })
        .limit(limit)
        .toArray();
      return rows.map(({ requestId, path, entries, expiresAt, conversationId }) => ({
        requestId,
        path,
        entries,
        expiresAt,
        conversationId,
      }));
    },

    async consumeWorkspaceDeletionReview(
      owner: ReviewOwner,
      rootKey: string,
      requestId: string,
      now: Date,
    ): Promise<PendingWorkspaceDeletion | null> {
      return collection().findOneAndDelete({
        ...owner,
        rootKey,
        requestId,
        expiresAt: { $gt: now },
      });
    },
  };
}

export type WorkspaceReviewMethods = ReturnType<typeof createWorkspaceReviewMethods>;
