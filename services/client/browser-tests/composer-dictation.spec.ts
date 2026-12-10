import { test, expect, type APIRequest } from './fixtures';
import { chatPage, chatRoom } from './chatFixture';
import {
  expectControlReachable,
  expectControlsUnclipped,
  expectDocumentContained,
} from './geometry';
import { fakeSpeech, speak, type VoiceWindow } from './speechFixture';

const emptyFeed = {
  items: [],
  total: 0,
  next_after_id: 0,
  next_before_id: null,
  has_more: false,
};

test('News Feed validates the handoff recipient without ending dictation or posting', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  fixtureAPI.get('/api/news-feed', emptyFeed);
  let posts = 0;
  fixtureAPI.mock('POST', '/api/news-feed', ({ request }: APIRequest) => {
    posts++;
    expect(request.postDataJSON()).toMatchObject({
      body: 'Hand this over',
      kind: 'handoff',
      handoff_to: 'codex',
    });
    return {
      id: 1,
      author: 'user',
      ...request.postDataJSON(),
      created_at: '2026-12-09T00:00:00Z',
    };
  });
  await page.goto('/news-feed');
  await page.getByText('Post details', { exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Update type' })
    .selectOption('handoff');
  await page
    .getByRole('button', { name: 'Start dictation', exact: true })
    .click();
  await speak(page, 'Hand this over', false);
  const input = page.getByRole('textbox', { name: 'Update', exact: true });
  const recipient = page.getByRole('textbox', { name: 'Hand off to' });
  await input.press('Enter');
  await expect(recipient).toBeFocused();
  expect(posts).toBe(0);
  await expect(input).toHaveValue('Hand this over');
  await expect(
    page.getByRole('button', { name: 'Stop dictation', exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as VoiceWindow).testRecognitionAborted),
  ).toBeFalsy();
  await recipient.fill('codex');
  await input.press('Enter');
  await expect.poll(() => posts).toBe(1);
});

test('Chat dictation sends visible speech with Enter and keeps Shift+Enter for newlines', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  const room = chatRoom();
  fixtureAPI.get('/api/chat', { items: [room], total: 1 });
  fixtureAPI.get('/api/chat/config', { participants: [] });
  fixtureAPI.get('/api/chat/1/messages', chatPage(room, []));
  let sends = 0;
  fixtureAPI.mock('POST', '/api/chat/1/messages', ({ request }: APIRequest) => {
    expect(request.postDataJSON().body).toBe('Typed first spoken next\n');
    sends += 1;
    return {
      id: 1,
      room_id: 1,
      author: 'user',
      body: request.postDataJSON().body,
      created_at: room.created_at,
    };
  });
  await page.goto('/chat');
  const input = page.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Typed first');
  const mic = page.getByRole('button', {
    name: 'Start dictation',
    exact: true,
  });
  await expectControlReachable(mic);
  await mic.click();
  await speak(page, 'spoken next', false);
  await expect(input).toHaveValue('Typed first spoken next');
  await expect(
    page.getByRole('button', { name: 'Send', exact: true }),
  ).toHaveCount(0);
  expect(sends).toBe(0);
  await expect(input).toBeFocused();
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('Typed first spoken next\n');
  await expectDocumentContained(page);
  await expectControlsUnclipped(page);
  const late = await page.evaluateHandle(
    () => (window as VoiceWindow).testRecognition!.onresult!,
  );
  await input.press('Enter');
  await expect.poll(() => sends).toBe(1);
  await expect(input).toHaveValue('');
  await input.fill('Next draft');
  await late.evaluate((callback) =>
    callback({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Late words' } }],
    }),
  );
  await expect(input).toHaveValue('Next draft');
  expect(
    await page.evaluate(() => (window as VoiceWindow).testRecognitionAborted),
  ).toBe(true);
  await expectDocumentContained(page);
  await expectControlsUnclipped(page);
});

test('News Feed dictation posts visible speech with Enter and keeps Shift+Enter for newlines', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  fixtureAPI.get('/api/news-feed', emptyFeed);
  let posts = 0;
  fixtureAPI.mock('POST', '/api/news-feed', ({ request }: APIRequest) => {
    expect(request.postDataJSON().body).toBe('My update with voice');
    posts += 1;
    return {
      id: 1,
      author: 'user',
      ...request.postDataJSON(),
      created_at: '2026-12-09T00:00:00Z',
    };
  });
  await page.goto('/news-feed');
  const input = page.getByRole('textbox', { name: 'Update', exact: true });
  await input.fill('My update');
  const mic = page.getByRole('button', {
    name: 'Start dictation',
    exact: true,
  });
  await expectControlReachable(mic);
  await mic.click();
  await speak(page, 'with voice', false);
  await expect(input).toHaveValue('My update with voice');
  await expect(
    page.getByRole('button', { name: 'Post update', exact: true }),
  ).toHaveCount(0);
  expect(posts).toBe(0);
  await expect(input).toBeFocused();
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('My update with voice\n');
  await expectDocumentContained(page);
  await expectControlsUnclipped(page);
  const late = await page.evaluateHandle(
    () => (window as VoiceWindow).testRecognition!.onresult!,
  );
  await input.press('Enter');
  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
  await input.fill('Next update');
  await late.evaluate((callback) =>
    callback({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Late words' } }],
    }),
  );
  await expect(input).toHaveValue('Next update');
  expect(
    await page.evaluate(() => (window as VoiceWindow).testRecognitionAborted),
  ).toBe(true);
  await expectDocumentContained(page);
  await expectControlsUnclipped(page);
});

test('Unsupported speech leaves typing and the existing draft available', async ({
  page,
  fixtureAPI,
}) => {
  await page.addInitScript(() => {
    const target = window as VoiceWindow;
    target.SpeechRecognition = undefined;
    target.webkitSpeechRecognition = undefined;
  });
  fixtureAPI.get('/api/news-feed', emptyFeed);
  await page.goto('/news-feed');
  await expect(
    page.getByRole('button', { name: 'Start dictation' }),
  ).toBeDisabled();
  await expect(page.getByText(/Voice typing is unavailable/)).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Update', exact: true });
  await input.fill('Keyboard draft remains usable');
  await expect(input).toHaveValue('Keyboard draft remains usable');
  await expect(
    page.getByRole('button', { name: 'Post update', exact: true }),
  ).toBeEnabled();
});

test('Available native speech constructor initializes without activating a microphone', async ({
  page,
  fixtureAPI,
}) => {
  fixtureAPI.get('/api/news-feed', emptyFeed);
  await page.goto('/news-feed');
  const available = await page.evaluate(() => {
    const target = window as VoiceWindow;
    const Constructor =
      target.SpeechRecognition ?? target.webkitSpeechRecognition;
    if (!Constructor) return false;
    const instance = new Constructor();
    return (
      typeof instance.start === 'function' &&
      typeof instance.stop === 'function' &&
      typeof instance.abort === 'function'
    );
  });
  test.skip(
    !available,
    'This browser build has no native speech recognition constructor.',
  );
  await expect(
    page.getByRole('button', { name: 'Start dictation' }),
  ).toBeEnabled();
});

for (const target of ['chat', 'news-feed'] as const) {
  test(`${target} submits speech arriving immediately before Enter without waiting for React`, async ({
    page,
    fixtureAPI,
  }) => {
    await fakeSpeech(page);
    const room = chatRoom();
    const endpoint =
      target === 'chat' ? '/api/chat/1/messages' : '/api/news-feed';
    if (target === 'chat') {
      fixtureAPI.get('/api/chat', { items: [room], total: 1 });
      fixtureAPI.get('/api/chat/config', { participants: [] });
      fixtureAPI.get(endpoint, chatPage(room, []));
    } else fixtureAPI.get(endpoint, emptyFeed);
    let sends = 0;
    fixtureAPI.mock('POST', endpoint, ({ request }: APIRequest) => {
      sends++;
      expect(request.postDataJSON().body).toBe(
        'Speech arriving just before Enter',
      );
      return {
        id: 1,
        room_id: 1,
        author: 'user',
        ...request.postDataJSON(),
        created_at: room.created_at,
      };
    });
    await page.goto('/' + target);
    const input = page.getByRole('textbox', {
      name: target === 'chat' ? 'Message' : 'Update',
      exact: true,
    });
    await page
      .getByRole('button', { name: 'Start dictation', exact: true })
      .click();
    await speak(page, 'Speech arriving just before Enter', false);
    await input.press('Enter');
    await expect.poll(() => sends).toBe(1);
    await expect(input).toHaveValue('');
    expect(
      await page.evaluate(() => (window as VoiceWindow).testRecognitionAborted),
    ).toBe(true);
    await input.press('Enter');
    expect(sends).toBe(1);
  });
}
