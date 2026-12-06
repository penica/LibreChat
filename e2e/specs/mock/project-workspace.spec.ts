import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import cleanupUser from '../../setup/cleanupUser';
import { getSecondaryE2EUser } from '../../setup/users.mock';
import { closeContext, expect, test } from './fixtures';
import {
  getAccessToken,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from './helpers';

const root = process.env.E2E_PROJECT_WORKSPACE_ROOT;
const browse = process.env.E2E_PROJECT_WORKSPACE_BROWSE === '1';
const attachLabel = browse ? 'Create folder' : 'Attach folder';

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
      await page.getByRole('button', { name: attachLabel, exact: true }).click();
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

  test('a collaborator can write from their own chat until the owner revokes access', async ({
    page,
    browser,
    request,
    baseURL,
  }) => {
    if (!root || !baseURL) throw new Error('Workspace root and browser origin are required');
    test.setTimeout(120_000);
    const id = randomUUID();
    const folder = `workspace-shared-${id}`;
    const filename = 'collaborator.txt';
    const name = `Shared ${id}`;
    const member = { ...getSecondaryE2EUser(), email: `workspace-${id}@example.test` };

    await page.goto('/projects');
    const token = await getAccessToken(page);
    if (!token) throw new Error('Workspace owner is not signed in');
    const headers = { Authorization: `Bearer ${token}` };
    const made = await request.post('/api/projects', { headers, data: { name } });
    expect(made.status()).toBe(201);
    const project = (await made.json()) as { _id: string };
    const url = `/projects/${encodeURIComponent(project._id)}`;
    const context = await browser.newContext({ baseURL, storageState: undefined });

    try {
      const registered = await request.post('/api/auth/register', {
        data: { ...member, confirm_password: member.password },
      });
      expect(registered.ok()).toBeTruthy();
      await page.goto(url);
      await page.getByLabel('Folder path', { exact: true }).fill(folder);
      await page.getByRole('button', { name: attachLabel, exact: true }).click();
      await expect(page.getByText(folder, { exact: true })).toBeVisible();

      // Create an owner-only conversation within the workspace.
      await page.goto(`/c/new?projectId=${encodeURIComponent(project._id)}`);
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      const privateMarker = `owner-private-${id}`;
      await sendMessageAndWaitForCompletion(page, privateMarker);
      const ownerChat = new URL(page.url()).pathname;

      await page.goto(url);
      await page.getByRole('button', { name: 'Workspace collaborators', exact: true }).click();
      const grants = page.getByRole('dialog');
      await grants.getByLabel('Collaborator email', { exact: true }).fill(member.email);
      await grants.getByRole('button', { name: 'Grant access', exact: true }).click();
      await expect(grants.getByText(member.email, { exact: true })).toBeVisible();

      const collaborator = await context.newPage();
      await collaborator.goto('/login');
      await collaborator.getByLabel('Email', { exact: true }).fill(member.email);
      await collaborator.getByLabel('Password', { exact: true }).fill(member.password);
      await collaborator.getByTestId('login-button').click();
      await collaborator.waitForURL(/\/c\/new/);
      await collaborator.goto(ownerChat);
      await expect(collaborator.getByText(privateMarker, { exact: true })).toHaveCount(0);

      await collaborator.goto('/projects');
      const shared = collaborator.getByRole('region', { name: 'Shared with you' });
      await shared.getByRole('button', { name, exact: true }).click();
      await expect(collaborator.getByText(folder, { exact: true })).toBeVisible();
      await expect(
        collaborator.getByRole('button', { name: 'Workspace collaborators', exact: true }),
      ).toHaveCount(0);
      await collaborator.getByRole('button', { name: `New chat in ${name}`, exact: true }).click();
      await selectMockEndpoint(collaborator, MOCK_ENDPOINTS[0]);
      await sendMessageAndWaitForCompletion(
        collaborator,
        `E2E_PROJECT_WORKSPACE:create:${filename}`,
      );
      expect(await readFile(join(root, folder, filename), 'utf8')).toBe('live workspace content');

      await grants.getByRole('button', { name: 'Revoke access', exact: true }).click();
      await expect(grants.getByText(member.email, { exact: true })).toHaveCount(0);
      await sendMessageAndWaitForCompletion(
        collaborator,
        'E2E_PROJECT_WORKSPACE:create:after-revocation.txt',
      );
      await expect(
        collaborator
          .getByTestId('screenshot-target')
          .getByText('E2E project workspace tool unavailable'),
      ).toBeVisible();
      await expect
        .poll(() =>
          readFile(join(root, folder, 'after-revocation.txt'), 'utf8').catch(
            (error: NodeJS.ErrnoException) => error.code,
          ),
        )
        .toBe('ENOENT');
    } finally {
      await closeContext(context);
      await request.delete(`/api/projects/${project._id}`, { headers });
      await cleanupUser(member);
    }
  });

  test('browses and links the same existing nested folder to two projects', async ({
    page,
    request,
  }) => {
    test.skip(!browse, 'Enable the folder browser with E2E_PROJECT_WORKSPACE_BROWSE=1');
    if (!root) throw new Error('Workspace root is not configured');
    test.setTimeout(120_000);
    const parent = `z-picker-${randomUUID()}`;
    const path = `${parent}/notes`;
    const file = join(root, path, 'sentinel.txt');
    await Promise.all(
      ['a-picker', 'b-picker', path].map((dir) => mkdir(join(root, dir), { recursive: true })),
    );
    await writeFile(file, 'original content');

    await page.goto('/projects');
    const token = await getAccessToken(page);
    if (!token) throw new Error('Workspace test account is not signed in');
    const headers = { Authorization: `Bearer ${token}` };
    const list = await request.get('/api/projects/workspaces/folders', { headers });
    expect(list.ok()).toBeTruthy();
    expect(JSON.stringify(await list.json())).not.toContain(root);
    expect((await request.get('/api/projects/workspaces/folders')).status()).toBe(401);

    const projects: string[] = [];
    try {
      for (const suffix of ['first', 'second']) {
        const response = await request.post('/api/projects', {
          headers,
          data: { name: `Picker ${suffix}` },
        });
        expect(response.status()).toBe(201);
        const { _id } = (await response.json()) as { _id: string };
        projects.push(_id);
        await page.goto(`/projects/${_id}`);
        const button = page.getByRole('button', { name: 'Browse folders', exact: true });
        await button.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        const open = dialog.getByRole('button', { name: `Open ${parent}`, exact: true });
        if (suffix === 'first') {
          await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
          await expect(dialog).toBeHidden();
          await expect(button).toBeFocused();
          await page.keyboard.press('Enter');
          await expect(dialog).toBeVisible();
        }
        const more = dialog.getByRole('button', { name: 'Load more', exact: true });
        await expect(more).toBeVisible();
        while ((await more.isVisible()) && !(await open.isVisible())) {
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url().includes('/api/projects/workspaces/folders?') &&
                response.url().includes('cursor='),
            ),
            more.click(),
          ]);
          await expect
            .poll(async () => !(await more.isVisible()) || (await more.isEnabled()))
            .toBe(true);
        }
        await open.click();
        await expect(dialog.getByText('sentinel.txt')).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Select notes', exact: true }).click();
        await expect(dialog.getByText(`Selected folder: ${path}`)).toBeVisible();
        await dialog.getByRole('button', { name: 'Link existing folder', exact: true }).click();
        await expect(dialog).toBeHidden();
        await expect(page.getByText(path, { exact: true })).toBeVisible();
      }
      expect(await readFile(file, 'utf8')).toBe('original content');
    } finally {
      for (const id of projects) await request.delete(`/api/projects/${id}`, { headers });
    }
  });
});
