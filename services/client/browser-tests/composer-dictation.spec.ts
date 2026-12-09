import type { Page } from '@playwright/test';
import { test, expect, type APIRequest } from './fixtures';
import { chatDetail, chatRoom } from './chatFixture';
import {
  expectControlReachable,
  expectControlsUnclipped,
  expectDocumentContained,
} from './geometry';
import type {
  SpeechRecognitionClient,
  SpeechResultEvent,
} from '../src/types/speechRecognition';

type VoiceWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionClient;
  webkitSpeechRecognition?: new () => SpeechRecognitionClient;
  testRecognition?: SpeechRecognitionClient;
  testRecognitionAborted?: boolean;
};

async function fakeSpeech(page: Page) {
  await page.addInitScript(() => {
    const target = window as VoiceWindow;
    target.SpeechRecognition = class implements SpeechRecognitionClient {
      continuous = false;
      interimResults = false;
      lang = '';
      onstart: (() => void) | null = null;
      onresult: ((event: SpeechResultEvent) => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        target.testRecognition = this;
      }
      start() {
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        target.testRecognitionAborted = true;
      }
    };
  });
}

async function speak(page: Page, text: string) {
  await page.evaluate((transcript) => {
    (window as VoiceWindow).testRecognition!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript } }],
    });
  }, text);
}

test('Chat dictation enters a reviewable draft and stops before explicit Send', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  const room = chatRoom();
  fixtureAPI.get('/api/chat', { items: [room], total: 1 });
  fixtureAPI.get('/api/chat/config', { participants: [] });
  fixtureAPI.get('/api/chat/1', chatDetail(room, []));
  let sends = 0;
  fixtureAPI.mock('POST', '/api/chat/1/messages', ({ request }: APIRequest) => {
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
  await speak(page, 'spoken next');
  await expect(input).toHaveValue('Typed first spoken next');
  await expect(
    page.getByRole('button', { name: 'Send', exact: true }),
  ).toBeDisabled();
  expect(sends).toBe(0);
  await page
    .getByRole('button', { name: 'Stop dictation', exact: true })
    .click();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => sends).toBe(1);
  await expectDocumentContained(page);
  await expectControlsUnclipped(page);
});

test('News Feed dictation remains unsent until explicitly posted', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  fixtureAPI.get('/api/news-feed', {
    items: [],
    total: 0,
    next_after_id: 0,
    next_before_id: null,
    has_more: false,
  });
  let posts = 0;
  fixtureAPI.mock('POST', '/api/news-feed', ({ request }: APIRequest) => {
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
  await speak(page, 'with voice');
  await expect(input).toHaveValue('My update with voice');
  await expect(
    page.getByRole('button', { name: 'Post update', exact: true }),
  ).toBeDisabled();
  expect(posts).toBe(0);
  await page
    .getByRole('button', { name: 'Stop dictation', exact: true })
    .click();
  await page.getByRole('button', { name: 'Post update', exact: true }).click();
  await expect.poll(() => posts).toBe(1);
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
  fixtureAPI.get('/api/news-feed', {
    items: [],
    total: 0,
    next_after_id: 0,
    next_before_id: null,
    has_more: false,
  });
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
  fixtureAPI.get('/api/news-feed', {
    items: [],
    total: 0,
    next_after_id: 0,
    next_before_id: null,
    has_more: false,
  });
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
