import { test, expect, type APIRequest } from './fixtures';
import { chatDetail, chatMessage, chatRoom } from './chatFixture';
import { fakeSpeech, speak } from './speechFixture';
import {
  expectControlReachable,
  expectDocumentContained,
  expectControlsUnclipped,
} from './geometry';

test('A closed room reopens with its history and draft, then accepts a dictated message', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  let room = chatRoom();
  const history = chatMessage(1, { body: 'Earlier conversation stays here.' });
  const messages = [history];
  let reopens = 0;
  let posts = 0;
  fixtureAPI.get('/api/chat', () => ({ items: [room], total: 1 }));
  fixtureAPI.get('/api/chat/config', { participants: [] });
  fixtureAPI.get('/api/chat/1', ({ url }: APIRequest) =>
    chatDetail(
      room,
      messages,
      Number(url.searchParams.get('after_message_id') || 0),
    ),
  );
  fixtureAPI.mock('POST', '/api/chat/1/stop', () => {
    room = { ...room, state: 'closed', closed_at: '2026-12-09T23:00:00Z' };
    return room;
  });
  fixtureAPI.mock('POST', '/api/chat/1/reopen', () => {
    reopens++;
    room = { ...room, state: 'open', closed_at: null };
    return room;
  });
  fixtureAPI.mock('POST', '/api/chat/1/messages', ({ request }: APIRequest) => {
    posts++;
    expect(request.postDataJSON().body).toBe('Keep my draft and continue');
    const message = chatMessage(2, {
      author: 'user',
      body: request.postDataJSON().body,
    });
    messages.push(message);
    return message;
  });
  await page.goto('/chat');
  await expect(page.getByText(history.body, { exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Keep my draft');
  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('reopen');
    await dialog.accept();
  });
  await page
    .getByRole('button', { name: 'Stop Agent Access', exact: true })
    .click();
  const reopen = page.getByRole('button', { name: 'Reopen room', exact: true });
  await expect(reopen).toBeEnabled();
  await expect(input).toBeDisabled();
  await expect(input).toHaveValue('Keep my draft');
  await expect(
    page.getByRole('button', { name: 'Start dictation', exact: true }),
  ).toBeDisabled();
  await page.setViewportSize({
    width: page.viewportSize()!.width,
    height: 500,
  });
  await expectControlReachable(reopen);
  await expectDocumentContained(page);
  await reopen.click();
  await expect(input).toBeEnabled();
  expect(reopens).toBe(1);
  expect(posts).toBe(0);
  await expect(input).toHaveValue('Keep my draft');
  await expect(page.getByText(history.body, { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Copy', exact: true }),
  ).toBeEnabled();
  await page
    .getByRole('button', { name: 'Start dictation', exact: true })
    .click();
  await speak(page, 'and continue', false);
  await expect(input).toHaveValue('Keep my draft and continue');
  await input.press('Enter');
  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
  await expect(page.getByText(history.body, { exact: true })).toBeVisible();
  await expectControlsUnclipped(page);
});
