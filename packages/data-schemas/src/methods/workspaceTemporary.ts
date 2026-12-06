import { createHash } from 'node:crypto';
import type { Mongoose } from 'mongoose';

export interface TemporaryWorkspaceScope {
  rootKey: string;
  projectId: string;
  tenantId: string | null;
  user: string;
  conversationId: string;
}

export type TemporaryWorkspaceItem = {
  identity: string;
  kind: 'file' | 'directory';
};

function key(scope: TemporaryWorkspaceScope, path: string) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope.rootKey,
        scope.projectId,
        scope.tenantId,
        scope.user,
        scope.conversationId,
        path,
      ]),
    )
    .digest('hex');
}

export function createWorkspaceTemporaryMethods(mongoose: Mongoose) {
  const collection = () =>
    mongoose.connection
      .getClient()
      .db(mongoose.connection.name)
      .collection<TemporaryWorkspaceItem & { _id: string }>('projectworkspacetemporary');

  return {
    async getTemporaryWorkspaceItem(
      scope: TemporaryWorkspaceScope,
      path: string,
    ): Promise<TemporaryWorkspaceItem | null> {
      const row = await collection().findOne({ _id: key(scope, path) });
      return row ? { identity: row.identity, kind: row.kind } : null;
    },

    async saveTemporaryWorkspaceItem(
      scope: TemporaryWorkspaceScope,
      path: string,
      item: TemporaryWorkspaceItem,
    ): Promise<void> {
      await collection().updateOne({ _id: key(scope, path) }, { $set: item }, { upsert: true });
    },

    async forgetTemporaryWorkspaceItem(
      scope: TemporaryWorkspaceScope,
      path: string,
      item: TemporaryWorkspaceItem,
    ): Promise<void> {
      await collection().deleteOne({ _id: key(scope, path), ...item });
    },
  };
}

export type WorkspaceTemporaryMethods = ReturnType<typeof createWorkspaceTemporaryMethods>;
