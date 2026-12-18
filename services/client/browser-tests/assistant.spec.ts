import { test, expect, type APIRequest } from './fixtures';
import { fakeSpeech, speak, type VoiceWindow } from './speechFixture';
import { expectControlReachable, expectDocumentContained } from './geometry';
import { flatQueueFixture } from './actionItemQueueFixture';
import { actionItem } from '../src/pages/__tests__/actionItemFixture';
import { epicGroup } from '../src/pages/__tests__/actionItemEpicFixture';

const id = '10000000-0000-4000-8000-000000000001';
const root = '/api/assistant';
const conversation = root + '/conversations/' + id;
const initial = () => ({
  id,
  messages: [] as {
    id?: number;
    type: string;
    data: { content: string; id?: string };
  }[],
  turn: null as null | { status: string; error: string | null },
  actions: [] as {
    id: string;
    name: string;
    status: string;
    arguments: object;
    result: string | null;
    expires_at: string;
  }[],
});

function registerAssistant(
  fixtureAPI: {
    get: (path: string, response: unknown) => void;
    mock: (method: 'POST', path: string, response: unknown) => void;
  },
  state: () => ReturnType<typeof initial>,
) {
  fixtureAPI.get(root + '/config', {
    model: 'device-model',
    profile: 'company',
    region: 'us-east-1',
  });
  fixtureAPI.get(root + '/tools', { servers: [], tool_count: 0 });
  fixtureAPI.get(conversation, state);
  fixtureAPI.mock('POST', root + '/conversations', { id });
}

const completedAction = () => ({
  id: 'changed',
  name: 'Updated saved data',
  status: 'completed',
  arguments: {},
  result: 'Updated',
  expires_at: '2099-01-01T00:00:00Z',
});

test('Failed assistant changes explain their outcome and a new request can continue safely', async ({
  page,
  fixtureAPI,
}) => {
  let rows = [actionItem(1)];
  let state = initial();
  let sends = 0;
  flatQueueFixture(fixtureAPI, () => ({ items: rows, total: rows.length }));
  fixtureAPI.get('/api/action-items/projects', { items: [], total: 0 });
  registerAssistant(fixtureAPI, () => state);
  const message =
    'No change was applied. Read the current item before correcting the request.';
  fixtureAPI.mock('POST', conversation + '/send', () => {
    sends++;
    state = {
      ...state,
      actions: [
        {
          ...completedAction(),
          status: sends === 1 ? 'failed' : 'completed',
          result:
            sends === 1
              ? JSON.stringify({ not_applied: true, message })
              : 'Updated',
        },
      ],
    };
    if (sends === 2)
      rows = [actionItem(1, { title: 'Correct target updated', revision: 2 })];
    return state;
  });
  await page.goto('/action-items');
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Message Agent Smith' });
  await input.fill('Update the requested task');
  await input.press('Enter');
  await expect(page.getByText('Not applied', { exact: true })).toBeVisible();
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  expect(sends).toBe(1);
  await expect(
    page.getByRole('button', { name: 'Task 1', exact: true }),
  ).toBeVisible();
  await input.fill('Read the current target and correct the request');
  await input.press('Enter');
  await expect(
    page.getByRole('button', { name: 'Correct target updated', exact: true }),
  ).toBeVisible();
  expect(sends).toBe(2);
});

test('A completed assistant action refreshes current Action Items without losing filters or the next draft', async ({
  page,
  fixtureAPI,
}) => {
  let rows = [actionItem(1)];
  let state = initial();
  let reads = 0;
  flatQueueFixture(fixtureAPI, () => {
    reads++;
    return { items: rows, total: rows.length };
  });
  fixtureAPI.get('/api/action-items/projects', { items: [], total: 0 });
  registerAssistant(fixtureAPI, () => state);
  fixtureAPI.mock('POST', conversation + '/send', () => {
    rows = [actionItem(1, { title: 'Task refreshed by Smith', revision: 2 })];
    state = { ...state, actions: [completedAction()] };
    return state;
  });
  await page.goto('/action-items?q=Task&status=open');
  await expect(
    page.getByRole('button', { name: 'Task 1', exact: true }),
  ).toBeVisible();
  const before = reads;
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Message Agent Smith' });
  await input.fill('Update task');
  await input.press('Enter');
  await expect(
    page.getByRole('button', { name: 'Task refreshed by Smith', exact: true }),
  ).toBeVisible({ timeout: 2000 });
  expect(reads).toBeGreaterThan(before);
  await expect(page).toHaveURL(/q=Task&status=open/);
  await input.fill('My next draft');
  await page.getByRole('button', { name: 'Close assistant' }).click();
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  await expect(input).toHaveValue('My next draft');
});

test('Assistant refresh waits for an Epic edit to finish and preserves the search and draft', async ({
  page,
  fixtureAPI,
}) => {
  let epic = epicGroup(1, []).epic;
  epic = { ...epic, title: 'Delivery Epic' };
  let reads = 0;
  let state = initial();
  fixtureAPI.get('/api/action-items/epics', () => {
    reads++;
    return { items: [epic] };
  });
  registerAssistant(fixtureAPI, () => state);
  fixtureAPI.mock('POST', conversation + '/send', () => {
    epic = { ...epic, title: 'Delivery updated by Smith', revision: 2 };
    state = { ...state, actions: [completedAction()] };
    return state;
  });
  await page.goto('/action-items/epics');
  await page.getByRole('textbox', { name: 'Search Epics' }).fill('Delivery');
  await page
    .getByRole('button', { name: 'Rename Epic Delivery Epic', exact: true })
    .click();
  const editor = page.getByRole('textbox', { name: 'Epic name', exact: true });
  await editor.fill('My unsaved Epic name');
  const before = reads;
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Message Agent Smith' });
  await input.fill('Update Epic');
  await input.press('Enter');
  await expect(
    page.getByText('Updated saved data', { exact: true }),
  ).toBeVisible();
  expect(reads).toBe(before);
  await expect(editor).toHaveValue('My unsaved Epic name');
  await page.getByRole('button', { name: 'Close assistant' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(
    page.getByRole('cell', { name: 'Delivery updated by Smith', exact: true }),
  ).toBeVisible({ timeout: 2000 });
  await expect(page.getByRole('textbox', { name: 'Search Epics' })).toHaveValue(
    'Delivery',
  );
});

test('Global dock preserves drafts, dictates explicitly, previews changes and stops work', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  let state = initial();
  let sends = 0;
  let applies = 0;
  let stops = 0;
  fixtureAPI.get(root + '/config', {
    model: 'configured-bedrock-model',
    profile: 'company-profile',
    region: 'us-east-1',
    account: '123456789012',
  });
  fixtureAPI.get(root + '/tools', {
    servers: [{ key: '1', name: 'action-items', status: 'ready' }],
    tool_count: 20,
  });
  fixtureAPI.mock('POST', root + '/conversations', { id });
  fixtureAPI.get(conversation, () => state);
  fixtureAPI.mock('POST', conversation + '/send', ({ request }: APIRequest) => {
    sends++;
    state = {
      ...state,
      messages: [
        ...state.messages,
        {
          type: 'human',
          data: {
            content: request.postDataJSON().body,
            id: request.postDataJSON().request_id,
          },
        },
      ],
      turn: { status: 'waiting_for_confirmation', error: null },
      actions: [
        {
          id: 'action-1',
          name: 'harness: harness_upsert',
          status: 'pending',
          arguments: { name: 'coordination', item_type: 'rule' },
          expires_at: '2099-01-01T00:00:00Z',
          result: null,
        },
      ],
    };
    return state;
  });
  fixtureAPI.mock('POST', conversation + '/actions/action-1', () => {
    applies++;
    state.actions[0].status = 'completed';
    state.turn = { status: 'running', error: null };
    return state;
  });
  fixtureAPI.mock('POST', conversation + '/stop', () => {
    stops++;
    state.turn = {
      status: 'cancelled',
      error: 'Stopped; applied changes remain.',
    };
    return state;
  });
  await page.goto('/missing-page');
  const launcher = page.getByRole('button', {
    name: 'Agent Smith',
    exact: true,
  });
  await expectControlReachable(launcher);
  expect(sends).toBe(0);
  await launcher.click();
  const dock = page.getByRole('dialog', { name: 'Agent Smith' });
  const input = dock.getByRole('textbox', { name: 'Message Agent Smith' });
  await input.fill('Update my harness');
  await dock
    .getByRole('button', { name: 'Start dictation', exact: true })
    .click();
  await speak(page, 'with a coordination rule', false);
  await expect(input).toHaveValue('Update my harness with a coordination rule');
  expect(sends).toBe(0);
  await expect(
    dock.getByRole('button', { name: 'Send', exact: true }),
  ).toHaveCount(0);
  await dock.getByRole('button', { name: 'Close assistant' }).click();
  await launcher.click();
  await expect(input).toHaveValue('Update my harness with a coordination rule');
  await dock
    .getByRole('button', { name: 'Start dictation', exact: true })
    .click();
  await expect(input).toBeFocused();
  await input.press('Shift+Enter');
  await expect(input).toHaveValue(
    'Update my harness with a coordination rule\n',
  );
  expect(sends).toBe(0);
  await input.press('Enter');
  await expect(
    dock.getByRole('button', { name: 'Apply', exact: true }),
  ).toBeVisible();
  expect(sends).toBe(1);
  expect(applies).toBe(0);
  await expectControlReachable(
    dock.getByRole('button', { name: 'Apply', exact: true }),
  );
  await dock.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(
    dock.getByRole('button', { name: 'Stop', exact: true }),
  ).toBeVisible();
  await dock.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => stops).toBe(1);
  expect(applies).toBe(1);
  expect(sends).toBe(1);
  await input.fill('Keep this draft');
  await dock
    .getByRole('button', { name: 'Start dictation', exact: true })
    .click();
  await input.press('Escape');
  await expect(dock).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as VoiceWindow).testRecognitionAborted),
  ).toBe(true);
  await expect(launcher).toBeFocused();
  await launcher.click();
  await expect(input).toHaveValue('Keep this draft');
  await expectDocumentContained(page);
  await page.screenshot({ path: test.info().outputPath('assistant.png') });
  await page.setViewportSize({
    width: page.viewportSize()!.width,
    height: 500,
  });
  await expectControlReachable(input);
  await expectControlReachable(
    dock.getByRole('button', { name: 'Send', exact: true }),
  );
  await expectDocumentContained(page);
});

test('Opening, collapsing and restoring history never sends a message', async ({
  page,
  fixtureAPI,
}) => {
  await page.addInitScript(
    (value) => localStorage.setItem('smith-conversation', value),
    id,
  );
  fixtureAPI.get(root + '/config', {
    model: 'configured-bedrock-model',
    profile: 'company-profile',
    region: 'us-east-1',
    account: '123456789012',
  });
  fixtureAPI.get(root + '/tools', { servers: [], tool_count: 0 });
  fixtureAPI.get(conversation, {
    ...initial(),
    messages: [
      { type: 'human', data: { content: 'Earlier request' } },
      { type: 'ai', data: { content: 'Earlier reply' } },
    ],
  });
  await page.goto('/missing-page');
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  await expect(page.getByText('Earlier reply')).toBeVisible();
  await page.getByRole('button', { name: 'Close assistant' }).click();
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  await expect(page.getByText('Earlier request')).toBeVisible();
  expect(
    fixtureAPI.requests.filter((request) => request.method === 'POST'),
  ).toHaveLength(0);
});

test('Assistant history returns twenty messages and pins older pages while new replies arrive', async ({
  page,
  fixtureAPI,
}) => {
  await page.addInitScript(
    (value) => localStorage.setItem('smith-conversation', value),
    id,
  );
  const messages = Array.from({ length: 60 }, (_, index) => ({
    id: index + 1,
    type: 'ai',
    data: {
      content: `Reply ${index + 1}: ${'A detailed response about the current work. '.repeat(6)}`,
    },
  }));
  fixtureAPI.get(root + '/config', {
    model: 'configured-model',
    profile: 'company',
    region: 'us-east-1',
  });
  fixtureAPI.get(root + '/tools', { servers: [], tool_count: 0 });
  fixtureAPI.get(conversation, ({ url }: APIRequest) => {
    const before = Number(url.searchParams.get('before_id')) || Infinity;
    const selected = messages
      .filter((message) => message.id < before)
      .slice(-20);
    const first = selected[0]?.id ?? 0;
    return {
      ...initial(),
      messages: selected,
      page: {
        total: messages.length,
        first,
        last: selected.at(-1)?.id ?? 0,
        before_id: first > 1 ? first : null,
      },
    };
  });
  await page.goto('/missing-page');
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  const history = page.getByRole('region', {
    name: 'Assistant conversation',
    exact: true,
  });
  await expect(history.locator('article')).toHaveCount(20);
  await expect(page.getByText('Showing 41–60 of 60')).toBeVisible();
  const bottom = () =>
    history.evaluate(
      (element) =>
        element.scrollHeight - element.scrollTop - element.clientHeight,
    );
  await expect.poll(bottom).toBeLessThanOrEqual(1);
  await history.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(
    page.getByRole('button', { name: 'Jump to latest', exact: true }),
  ).toBeVisible();
  messages.push({
    id: 61,
    type: 'ai',
    data: { content: 'A new reply while you read older work.' },
  });
  await expect(page.getByText('Showing 42–61 of 61')).toBeVisible();
  expect(await history.evaluate((element) => element.scrollTop)).toBe(0);
  await page.getByRole('button', { name: 'Older', exact: true }).click();
  await expect(page.getByText('Showing 22–41 of 61')).toBeVisible();
  const pinned = await history.innerText();
  const input = page.getByRole('textbox', { name: 'Message Agent Smith' });
  await input.fill('Keep my next draft');
  messages.push({
    id: 62,
    type: 'ai',
    data: { content: 'Another new reply.' },
  });
  await expect(page.getByText('Showing 22–41 of 62')).toBeVisible();
  expect(await history.innerText()).toBe(pinned);
  await expect(history.locator('article')).toHaveCount(20);
  await page.getByRole('button', { name: 'Latest', exact: true }).click();
  await expect(page.getByText('Showing 43–62 of 62')).toBeVisible();
  await expect.poll(bottom).toBeLessThanOrEqual(1);
  await expect(input).toHaveValue('Keep my next draft');
  await page
    .getByRole('button', { name: 'Close assistant', exact: true })
    .click();
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  await expect.poll(bottom).toBeLessThanOrEqual(1);
  expect(
    fixtureAPI.requests.filter((request) => request.method === 'POST'),
  ).toHaveLength(0);
});

test('Enter immediately shows speech, stops recording and reconciles a delayed submission exactly once', async ({
  page,
  fixtureAPI,
}) => {
  await fakeSpeech(page);
  let state = initial();
  let releaseCreate!: (value: { id: string }) => void;
  let releaseSend!: (value: ReturnType<typeof initial>) => void;
  const attempts: { body: string; request_id: string }[] = [];
  fixtureAPI.get(root + '/config', {
    model: 'configured-model',
    profile: 'company',
    region: 'us-east-1',
  });
  fixtureAPI.get(root + '/tools', { servers: [], tool_count: 0 });
  fixtureAPI.get(conversation, () => state);
  fixtureAPI.mock(
    'POST',
    root + '/conversations',
    () =>
      new Promise((resolve) => {
        releaseCreate = resolve;
      }),
  );
  fixtureAPI.mock('POST', conversation + '/send', ({ request }: APIRequest) => {
    attempts.push(request.postDataJSON());
    return new Promise((resolve) => {
      releaseSend = resolve;
    });
  });
  await page.goto('/missing-page');
  await page.getByRole('button', { name: 'Agent Smith', exact: true }).click();
  const dock = page.getByRole('dialog', { name: 'Agent Smith' });
  await expect(
    page.getByRole('button', { name: 'Agent Smith', exact: true }),
  ).toHaveCount(0);
  const input = dock.getByRole('textbox', { name: 'Message Agent Smith' });
  await dock.getByRole('button', { name: 'Start dictation' }).click();
  await speak(page, 'Show this before any server reply', false);
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect(
    dock.getByText('Show this before any server reply', { exact: true }),
  ).toBeVisible();
  await expect(dock.getByText('Sending…', { exact: true })).toBeVisible();
  expect(attempts).toHaveLength(0);
  expect(
    await page.evaluate(() => (window as VoiceWindow).testRecognitionAborted),
  ).toBe(true);
  await input.fill('Preserve the next draft');
  releaseCreate({ id });
  await expect.poll(() => attempts.length).toBe(1);
  state = {
    ...state,
    messages: [
      {
        id: 1,
        type: 'human',
        data: { content: attempts[0].body, id: attempts[0].request_id },
      },
      {
        id: 2,
        type: 'ai',
        data: {
          content:
            '**Ready.**\n\n- One concise result\n- Another result\n\n<h3>HTML response</h3><p><em>Styled reply</em></p>\n\n[Review details](https://example.com/review)\n\n```text\nSaved successfully\n```',
        },
      },
    ],
    turn: { status: 'completed', error: null },
  };
  releaseSend(state);
  await expect(dock.getByText('Sending…', { exact: true })).toHaveCount(0);
  await expect(dock.getByText(attempts[0].body, { exact: true })).toHaveCount(
    1,
  );
  await expect(
    dock.getByRole('heading', { name: 'HTML response', level: 3 }),
  ).toBeVisible();
  await expect(dock.locator('.message-content em')).toHaveText('Styled reply');
  await expect(dock.locator('.message-content li')).toHaveCount(2);
  await expect(dock.locator('.message-content pre code')).toHaveText(
    'Saved successfully',
  );
  await expect(input).toHaveValue('Preserve the next draft');
  await page.screenshot({
    path: test.info().outputPath('agent-smith-readable-response.png'),
  });
  await dock.getByRole('button', { name: 'Close assistant' }).click();
  await expect(
    page.getByRole('button', { name: 'Agent Smith', exact: true }),
  ).toBeFocused();
  await expect(dock).toHaveCount(0);
});
