import { test, expect, type APIRequest } from './fixtures';
import { chatPage, chatMessage, chatRoom } from './chatFixture';
import { fakeSpeech, speak, type VoiceWindow } from './speechFixture';
import { expectControlReachable, expectDocumentContained } from './geometry';

for (const feed of ['Chat feed', 'News Feed'] as const) {
  test(`${feed} resizes and expands without replacing the draft or active recognition`, async ({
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
    const slider = page.getByRole('slider', { name: `${feed} height` });
    await slider.focus();
    await slider.press('Home');
    await expect
      .poll(() =>
        panel.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBe(320);
    await slider.press('ArrowRight');
    await expect
      .poll(() =>
        panel.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBe(340);
    await panel.scrollIntoViewIfNeeded();
    const corner = await panel.boundingBox();
    if (!corner) throw new Error('The resizable feed must be visible.');
    await page.mouse.move(
      corner.x + corner.width - 4,
      corner.y + corner.height - 4,
    );
    await page.mouse.down();
    await page.mouse.move(
      corner.x + corner.width - 4,
      corner.y + corner.height + 76,
      { steps: 8 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        panel.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeGreaterThan(340);
    const height = await panel.evaluate(
      (element) => element.getBoundingClientRect().height,
    );
    await input.fill('Draft');
    await page
      .getByRole('button', { name: 'Start dictation', exact: true })
      .click();
    await speak(page, 'voice', false);
    const scroll = page.getByRole('region', {
      name: isChat ? 'Chat messages' : 'News feed updates',
      exact: true,
    });
    const originalScroll = await scroll.elementHandle();
    const previousScroll = await scroll.evaluate((element) => {
      element.scrollTop = Math.min(
        30,
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      return element.scrollTop;
    });
    const originalInput = await input.elementHandle();
    const recognition = await page.evaluateHandle(
      () => (window as VoiceWindow).testRecognition,
    );
    await page
      .getByRole('button', { name: 'Expand view', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: `${feed} expanded view` });
    await expect(dialog).toBeVisible();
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
    expect(await scroll.evaluate((element) => element.scrollTop)).toBe(
      previousScroll,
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
    await expect
      .poll(() =>
        panel.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBe(height);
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
      page.getByRole('button', { name: 'Expand view', exact: true }),
    ).toBeFocused();
    await page.setViewportSize({
      width: page.viewportSize()!.width,
      height: 500,
    });
    await page
      .getByRole('button', { name: 'Expand view', exact: true })
      .click();
    await expectControlReachable(
      page.getByRole('button', { name: 'Restore view' }),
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
