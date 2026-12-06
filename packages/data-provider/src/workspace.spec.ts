import { chatProjectsConfigSchema } from './config';

describe('project workspace configuration', () => {
  it('is disabled unless a root is configured', () => {
    expect(chatProjectsConfigSchema.parse(undefined).workspace).toBeUndefined();
  });

  it('defaults to 30 days and accepts an admin override', () => {
    const root = '/srv/librechat/workspaces';
    expect(chatProjectsConfigSchema.parse({ workspace: { root } }).workspace).toEqual({
      root,
      retentionDays: 30,
      maxToolFileBytes: 65_536,
      maxToolEntries: 200,
      deletionReviewTtlMs: 900_000,
      maxCollaborators: 20,
      cleanupIntervalMs: 60_000,
      cleanupLeaseMs: 600_000,
      cleanupBatchSize: 20,
    });
    expect(
      chatProjectsConfigSchema.parse({ workspace: { root, retentionDays: 7 } }).workspace,
    ).toMatchObject({ root, retentionDays: 7 });
  });

  it('only enables directory discovery with an explicit admin setting', () => {
    const root = '/srv/librechat/workspaces';
    expect(
      chatProjectsConfigSchema.parse({ workspace: { root } }).workspace?.browseEnabled,
    ).not.toBe(true);
    expect(
      chatProjectsConfigSchema.parse({ workspace: { root, browseEnabled: true } }).workspace
        ?.browseEnabled,
    ).toBe(true);
  });

  it.each([
    {},
    { root: 'relative/path' },
    { root: '/valid\0invalid' },
    { root: '/valid', retentionDays: 0 },
    { root: '/valid', retentionDays: 1.5 },
  ])('rejects invalid workspace settings %p', (workspace) => {
    expect(chatProjectsConfigSchema.safeParse({ workspace }).success).toBe(false);
  });
});
