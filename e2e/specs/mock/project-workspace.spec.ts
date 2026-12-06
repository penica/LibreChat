import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from './fixtures';
import {
  getAccessToken,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from './helpers';

const root = process.env.E2E_PROJECT_WORKSPACE_ROOT;

test.describe('server project workspace', () => {
  test.skip(!root, 'Set E2E_PROJECT_WORKSPACE_ROOT to a disposable server directory');

  test('attaches a live folder, confirms chat deletion, and restores the project', async ({
    page,
    request,
  }) => {
    if (!root) throw new Error('Workspace root is not configured');
    test.setTimeout(120_000);
    const folder = `workspace-${randomUUID()}`;
    const filename = 'notes.txt';
    const name = `Workspace ${folder}`;
    const file = join(root, folder, filename);

    await page.goto('/projects');
    const token = await getAccessToken(page);
    if (!token) throw new Error('Workspace test account is not signed in');
    const headers = { Authorization: `Bearer ${token}` };
    const made = await request.post('/api/projects', { headers, data: { name } });
    expect(made.status()).toBe(201);
    const project = (await made.json()) as { _id: string };
    const url = `/projects/${encodeURIComponent(project._id)}`;
    let archived = false;

    try {
      await page.goto(url);
      await page.getByLabel('Folder path', { exact: true }).fill(folder);
      await page.getByRole('button', { name: 'Attach folder', exact: true }).click();
      await expect(page.getByText(folder, { exact: true })).toBeVisible();

      await page.goto(`/c/new?projectId=${encodeURIComponent(project._id)}`);
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      const transcript = page.getByTestId('screenshot-target');
      await sendMessageAndWaitForCompletion(page, `E2E_PROJECT_WORKSPACE:create:${filename}`);
      await expect(transcript.getByText('E2E project workspace tool finished')).toHaveCount(1);
      await expect.poll(() => readFile(file, 'utf8')).toBe('live workspace content');

      await sendMessageAndWaitForCompletion(page, `E2E_PROJECT_WORKSPACE:review:${filename}`);
      await expect(transcript.getByText('E2E project workspace tool finished')).toHaveCount(2);
      expect(await readFile(file, 'utf8')).toBe('live workspace content');

      await page.goto(url);
      await page.getByRole('button', { name: 'Pending deletions', exact: true }).click();
      const reviews = page.getByRole('dialog');
      await expect(reviews.getByText(filename, { exact: true })).toBeVisible();
      await reviews.getByRole('button', { name: 'Review deletion', exact: true }).click();
      expect(await readFile(file, 'utf8')).toBe('live workspace content');
      await reviews.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
      await expect(reviews.getByText('Deletion completed.', { exact: true })).toBeVisible();
      await expect
        .poll(() => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => error.code))
        .toBe('ENOENT');

      const deleted = await request.delete(`/api/projects/${project._id}`, { headers });
      expect(deleted.status()).toBe(200);
      archived = true;
      await page.goto('/projects');
      const recovery = page.getByRole('region', { name: 'Recently deleted projects' });
      await expect(recovery.getByText(name, { exact: true })).toBeVisible();
      await recovery
        .getByRole('listitem')
        .filter({ hasText: name })
        .getByRole('button', { name: 'Restore project', exact: true })
        .click();
      await expect(recovery.getByText(name, { exact: true })).toHaveCount(0);
      archived = false;
      await page.goto(url);
      await expect(page.getByText(folder, { exact: true })).toBeVisible();
    } finally {
      if (!archived) await request.delete(`/api/projects/${project._id}`, { headers });
    }
  });
});
