import { test, expect, type APIRequest } from './fixtures';
import { chatPage, chatMessage, chatRoom } from './chatFixture';
import { fakeSpeech, speak, type VoiceWindow } from './speechFixture';
import { expectControlReachable, expectDocumentContained } from './geometry';

for (const feed of ['Chat feed', 'News Feed'] as const) {
  test(`${feed} opens a full-screen modal with one scroll surface and preserves live dictation`, async ({
    page,
    fixtureAPI,
  }, testInfo) => {
    await fakeSpeech(page);
    const isChat = feed === 'Chat feed';
    const room = chatRoom();
    if (isChat) {
      fixtureAPI.get('/api/chat', { items: [room], total: 1 });
      fixtureAPI.get('/api/chat/config', { participants: [] });
      fixtureAPI.get('/api/chat/1/messages', ({ url }: APIRequest) =>
        chatPage(
          room,
          Array.from({ length: 20 }, (_, index) => chatMessage(index + 1)),
          url,
        ),
      );
    } else {
      fixtureAPI.get('/api/news-feed', {
        items: [],
        total: 0,
        next_after_id: 0,
        next_before_id: null,
        has_more: false,
      });
    }
    await page.goto(isChat ? '/chat' : '/news-feed');
    const panel = page.getByRole('region', { name: feed, exact: true });
    const input = page.getByRole('textbox', {
      name: isChat ? 'Message' : 'Update',
      exact: true,
    });
    await expect(input).toBeEnabled();
    await expect(page.getByRole('slider')).toHaveCount(0);
    expect(
      await panel.evaluate((element) => getComputedStyle(element).resize),
    ).toBe('none');
    await page.locator('#main-content').evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(
      page.getByRole('heading', {
        name: isChat ? 'Chat Rooms' : 'News Feed',
        exact: true,
      }),
    ).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath('inline-feed.png') });
    await input.fill('Draft');
    await page
      .getByRole('button', { name: 'Start dictation', exact: true })
      .click();
    await speak(page, 'voice', false);
    const scroll = page.getByRole('region', {
      name: feed,
      exact: true,
    });
    const originalScroll = await scroll.elementHandle();
    const pageViewport = page.locator('#main-content');
    const previousScroll = await pageViewport.evaluate((element) => {
      element.scrollTop = Math.min(
        80,
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      return element.scrollTop;
    });
    const expectedScroll = await panel.evaluate((element) => {
      const main = document.querySelector('#main-content')!;
      return Math.max(
        0,
        main.getBoundingClientRect().top - element.getBoundingClientRect().top,
      );
    });
    const originalInput = await input.elementHandle();
    const recognition = await page.evaluateHandle(
      () => (window as VoiceWindow).testRecognition,
    );
    await page
      .getByRole('button', { name: 'Full screen', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: `${feed} full screen` });
    await expect(dialog).toBeVisible();
    expect(
      await panel.evaluate((element) => {
        const owners = [];
        for (
          let current: HTMLElement | null =
            element instanceof HTMLElement ? element : null;
          current;
          current = current.parentElement
        ) {
          if (
            ['auto', 'scroll'].includes(getComputedStyle(current).overflowY) &&
            current.scrollHeight > current.clientHeight + 1
          )
            owners.push(current);
        }
        return owners.length;
      }),
    ).toBeLessThanOrEqual(1);
    expect(
      await page
        .locator('.chat-transcript')
        .evaluate((element) =>
          ['auto', 'scroll'].includes(getComputedStyle(element).overflowY),
        ),
    ).toBe(false);
    await page.screenshot({ path: testInfo.outputPath('expanded-feed.png') });
    const bounds = await dialog.boundingBox();
    expect(bounds).toEqual({
      x: 0,
      y: 0,
      width: page.viewportSize()!.width,
      height: page.viewportSize()!.height,
    });
    expect(
      await input.evaluate(
        (element, original) => element === original,
        originalInput,
      ),
    ).toBe(true);
    expect(
      await page.evaluate(
        (original) => (window as VoiceWindow).testRecognition === original,
        recognition,
      ),
    ).toBe(true);
    expect(
      await scroll.evaluate(
        (element, original) => element === original,
        originalScroll,
      ),
    ).toBe(true);
    const targetScroll = await panel.evaluate(
      (element, requested) =>
        Math.min(
          requested,
          Math.max(0, element.scrollHeight - element.clientHeight),
        ),
      expectedScroll,
    );
    expect(await scroll.evaluate((element) => element.scrollTop)).toBeCloseTo(
      targetScroll,
      0,
    );
    expect(
      await page.evaluate(() => getComputedStyle(document.body).overflow),
    ).toBe('hidden');
    for (let index = 0; index < 4; index++) {
      await page.keyboard.press('Tab');
      expect(
        await dialog.evaluate((element) =>
          element.contains(document.activeElement),
        ),
      ).toBe(true);
    }
    await speak(page, 'voice continued', false);
    await expect(input).toHaveValue('Draft voice continued');
    await expect(
      page.getByRole('button', { name: 'Stop dictation', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    expect(
      await pageViewport.evaluate((element) => element.scrollTop),
    ).toBeCloseTo(previousScroll, 0);

    expect(
      await input.evaluate(
        (element, original) => element === original,
        originalInput,
      ),
    ).toBe(true);
    await expect(input).toHaveValue('Draft voice continued');
    expect(
      await page.evaluate(() => (window as VoiceWindow).testRecognitionAborted),
    ).not.toBe(true);
    await expect(
      page.getByRole('button', { name: 'Full screen', exact: true }),
    ).toBeFocused();
    await page.setViewportSize({
      width: page.viewportSize()!.width,
      height: 500,
    });
    await page
      .getByRole('button', { name: 'Full screen', exact: true })
      .click();
    await expectControlReachable(
      page.getByRole('button', { name: 'Close full screen' }),
    );
    await expectControlReachable(input);
    await expectDocumentContained(page);
    expect(
      fixtureAPI.requests.filter((request) => request.method !== 'GET'),
    ).toHaveLength(0);
  });
}

test('Chat shows only twenty messages and pins history while new messages arrive', async ({
  page,
  fixtureAPI,
}) => {
  const room = chatRoom();
  const messages = Array.from({ length: 45 }, (_, i) =>
    chatMessage(i + 1, { body: `Conversation message ${i + 1}` }),
  );
  fixtureAPI.get('/api/chat', { items: [room], total: 1 });
  fixtureAPI.get('/api/chat/config', { participants: [] });
  fixtureAPI.get('/api/chat/1/messages', ({ url }: APIRequest) => {
    expect(url.searchParams.get('limit')).toBe('20');
    return chatPage(room, messages, url);
  });
  await page.goto('/chat');
  const transcript = page.getByRole('region', {
    name: 'Chat messages',
    exact: true,
  });
  await expect(transcript.locator('article')).toHaveCount(20);
  await expect(
    transcript.getByText('Conversation message 45', { exact: true }),
  ).toBeVisible();
  const pager = page.getByRole('group', { name: 'Chat message pagination' });
  await pager.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(pager).toContainText('Showing 21–40 of 45');
  messages.push(chatMessage(46, { body: 'A newly arrived message' }));
  await expect(
    page.getByRole('button', { name: 'Back to latest' }),
  ).toBeVisible();
  await page.waitForTimeout(2200);
  await expect(pager).toContainText('Showing 21–40 of 45');
  await expect(
    transcript.getByText('A newly arrived message'),
  ).not.toBeAttached();
  await page.getByRole('button', { name: 'Back to latest' }).click();
  await expect(transcript.getByText('A newly arrived message')).toBeVisible();
  await expect(transcript.locator('article')).toHaveCount(20);
});

for (const state of ['open', 'closed'] as const) {
  test(`Chat ${state} room header has even action spacing and an aligned full-screen close control`, async ({
    page,
    fixtureAPI,
  }) => {
    const room = chatRoom({ state });
    fixtureAPI.get('/api/chat', { items: [room], total: 1 });
    fixtureAPI.get('/api/chat/config', { participants: [] });
    fixtureAPI.get('/api/chat/1/messages', ({ url }: APIRequest) =>
      chatPage(room, [], url),
    );
    await page.goto('/chat');
    await page
      .getByRole('button', { name: 'Full screen', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Chat feed full screen' });
    const close = dialog.getByRole('button', { name: 'Close full screen' });
    const actions = dialog.locator('.chat-room-actions');
    await expectControlReachable(close);
    await expectDocumentContained(page);
    const boxes = await actions.locator('button').evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      }),
    );
    for (let index = 1; index < boxes.length; index++) {
      const prior = boxes[index - 1];
      const current = boxes[index];
      if (Math.abs(current.y - prior.y) < 1)
        expect(current.x - prior.x - prior.width).toBeCloseTo(8, 0);
    }
    if (page.viewportSize()!.width >= 1024) {
      const bounds = await close.boundingBox();
      expect(Math.abs(bounds!.y - boxes[0].y)).toBeLessThanOrEqual(1);
      expect(Math.abs(bounds!.height - boxes[0].height)).toBeLessThanOrEqual(1);
      expect(boxes.at(-1)!.x + boxes.at(-1)!.width + 8).toBeLessThanOrEqual(
        bounds!.x,
      );
    }
    await page.screenshot({
      path: test.info().outputPath('chat-room-header-spacing.png'),
    });
    expect(
      fixtureAPI.requests.filter((request) => request.method !== 'GET'),
    ).toHaveLength(0);
  });
}
