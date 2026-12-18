import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssistantDock } from '../AssistantDock';
import { PageRefreshProvider } from '../../context/PageRefreshContext';
import { usePolling } from '../../hooks/usePolling';
import {
  FakeSpeechRecognition,
  installSpeechRecognition,
} from '../../test-utils/FakeSpeechRecognition';

const id = '10000000-0000-4000-8000-000000000001';
const snapshot = { id, messages: [], turn: null, actions: [] };
const json = (value: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('does no work until opened and no inference until explicitly sent', async () => {
  const fetch = vi.fn((path: string) =>
    json(
      path.endsWith('/config')
        ? { model: 'device model', profile: 'company', region: 'us-east-1' }
        : { servers: [], tool_count: 0 },
    ),
  );
  vi.stubGlobal('fetch', fetch);
  render(<AssistantDock />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(
    fetch.mock.calls.every(
      ([path]) => path.endsWith('/config') || path.endsWith('/tools'),
    ),
  ).toBe(true);
});

it('shows a dictated submission and stops recording before delayed conversation creation or delivery', async () => {
  installSpeechRecognition();
  let releaseCreate!: (value: Response) => void;
  let releaseSend!: (value: Response) => void;
  let serverState: unknown = snapshot;
  function acknowledge(value: unknown) {
    serverState = value;
    return json(value);
  }
  const attempts: { request_id: string; body: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, options?: RequestInit) => {
      if (path.endsWith('/config'))
        return json({
          model: 'fixture',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/conversations'))
        return new Promise<Response>((resolve) => {
          releaseCreate = resolve;
        });
      if (path.endsWith('/send')) {
        attempts.push(JSON.parse(options!.body as string));
        return new Promise<Response>((resolve) => {
          releaseSend = resolve;
        });
      }
      return json(serverState);
    }),
  );
  render(<AssistantDock />);
  const launcher = screen.getByRole('button', {
    name: 'Agent Smith',
  });
  fireEvent.click(launcher);
  expect(
    screen.queryByRole('button', { name: 'Agent Smith' }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole('dialog', { name: 'Agent Smith' }),
  ).toBeInTheDocument();
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
  const engine = FakeSpeechRecognition.instances.at(-1)!;
  const late = engine.onresult!;
  act(() => engine.result([['Show this immediately', false]]));
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(screen.getByLabelText('Assistant conversation')).toHaveTextContent(
    'Show this immediately',
  );
  expect(screen.getByText('Sending…')).toBeInTheDocument();
  expect(input).toHaveValue('');
  expect(engine.abort).toHaveBeenCalledOnce();
  expect(attempts).toHaveLength(0);
  fireEvent.change(input, { target: { value: 'My next draft' } });
  act(() =>
    late({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'late correction' } }],
    }),
  );
  await act(async () => releaseCreate(await json({ id })));
  await waitFor(() => expect(attempts).toHaveLength(1));
  await act(async () =>
    releaseSend(
      await acknowledge({
        ...snapshot,
        messages: [
          {
            id: 1,
            type: 'human',
            data: { content: attempts[0].body, id: attempts[0].request_id },
          },
        ],
        turn: { id: attempts[0].request_id, status: 'completed', error: null },
      }),
    ),
  );
  expect(input).toHaveValue('My next draft');
  expect(screen.getAllByText('Show this immediately')).toHaveLength(1);
  expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close assistant' }));
  expect(
    screen.queryByRole('dialog', { name: 'Agent Smith' }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Agent Smith' })).toHaveFocus();
});

it('retries an unconfirmed submission with its UUID without replacing a newer draft', async () => {
  localStorage.setItem('smith-conversation', id);
  let releaseSend!: (value: Response) => void;
  let serverState: unknown = snapshot;
  function acknowledge(value: unknown) {
    serverState = value;
    return json(value);
  }
  const attempts: { request_id: string; body: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, options?: RequestInit) => {
      if (path.endsWith('/config'))
        return json({
          model: 'fixture',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/send')) {
        attempts.push(JSON.parse(options!.body as string));
        return new Promise<Response>((resolve) => {
          releaseSend = resolve;
        });
      }
      return json(serverState);
    }),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.change(input, { target: { value: 'Original request' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(attempts).toHaveLength(1));
  fireEvent.change(input, { target: { value: 'Preserve my newer draft' } });
  await act(async () =>
    releaseSend(await json({ detail: 'Delivery uncertain' }, 503)),
  );
  expect(input).toHaveValue('Preserve my newer draft');
  expect(screen.getByText('Delivery unconfirmed')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry send' }));
  await waitFor(() => expect(attempts).toHaveLength(2));
  expect(attempts[1]).toEqual(attempts[0]);
  await act(async () =>
    releaseSend(
      await acknowledge({
        ...snapshot,
        messages: [
          {
            id: 1,
            type: 'human',
            data: { id: attempts[0].request_id, content: attempts[0].body },
          },
        ],
      }),
    ),
  );
  expect(input).toHaveValue('Preserve my newer draft');
  expect(screen.getAllByText('Original request')).toHaveLength(1);
});

it('paginates twenty messages with pinned cursors without resetting a draft or recording', async () => {
  installSpeechRecognition();
  localStorage.setItem('smith-conversation', id);
  const reads: string[] = [];
  const page = (older: boolean) => ({
    ...snapshot,
    messages: Array.from({ length: 20 }, (_, index) => ({
      id: (older ? 1 : 21) + index,
      type: 'human',
      data: { content: 'Message ' + ((older ? 1 : 21) + index) },
    })),
    page: {
      total: 40,
      first: older ? 1 : 21,
      last: older ? 20 : 40,
      before_id: older ? null : 21,
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) => {
      if (path.endsWith('/config'))
        return json({
          model: 'fixture',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      reads.push(path);
      return json(page(path.endsWith('?before_id=21')));
    }),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  await screen.findByText('Showing 21–40 of 40');
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
  const engine = FakeSpeechRecognition.instances.at(-1)!;
  act(() => engine.result([['Keep dictating', false]]));
  fireEvent.click(screen.getByRole('button', { name: 'Older' }));
  await screen.findByText('Showing 1–20 of 40');
  expect(screen.getAllByRole('article')).toHaveLength(20);
  expect(input).toHaveValue('Keep dictating');
  expect(engine.abort).not.toHaveBeenCalled();
  expect(reads.some((path) => path.endsWith('?before_id=21'))).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Latest' }));
  await screen.findByText('Showing 21–40 of 40');
  expect(input).toHaveValue('Keep dictating');
});

it('renders readable Markdown and suppresses tool progress and remote images', async () => {
  localStorage.setItem('smith-conversation', id);
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      json(
        path.endsWith('/config')
          ? { model: 'fixture', profile: 'company', region: 'us-east-1' }
          : path.endsWith('/tools')
            ? { servers: [] }
            : {
                ...snapshot,
                messages: [
                  {
                    type: 'ai',
                    data: {
                      content:
                        '<reasoning>Hidden deliberation</reasoning>Search proposals.',
                      tool_calls: [{ id: 'search' }],
                    },
                  },
                  {
                    type: 'ai',
                    data: {
                      content:
                        '**Created**\n\n- First item\n- Second item\n\n[Review](https://example.com/review)\n\n<h3>HTML response</h3><p><em>Styled reply</em></p>\n\n```text\nSaved\n```\n\n![Image omitted](https://example.com/tracker.png)\n\n<script>bad()</script>',
                    },
                  },
                ],
              },
      ),
    ),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  await screen.findByText('Created');
  const region = screen.getByLabelText('Assistant conversation');
  expect(region.querySelectorAll('ul li')).toHaveLength(2);
  expect(
    screen.getByRole('heading', { name: 'HTML response', level: 3 }),
  ).toBeVisible();
  expect(region.querySelector('em')).toHaveTextContent('Styled reply');
  expect(region.querySelector('pre code')).toHaveTextContent('Saved');
  expect(region.querySelector('strong')).toHaveTextContent('Agent Smith');
  expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute(
    'rel',
    'noopener noreferrer',
  );
  expect(region.querySelector('img')).toBeNull();
  expect(region.querySelector('script')).toBeNull();
  expect(region).not.toHaveTextContent('reasoning');
  expect(region).not.toHaveTextContent('Search proposals');
});

it('treats identical text after an accepted request as a separate intentional submission', async () => {
  localStorage.setItem('smith-conversation', id);
  const attempts: { request_id: string; body: string }[] = [];
  const state = {
    ...snapshot,
    messages: [] as {
      id: number;
      type: string;
      data: { content: string; id?: string };
    }[],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, options?: RequestInit) => {
      if (path.endsWith('/config'))
        return json({
          model: 'fixture',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/send')) {
        const sent = JSON.parse(options!.body as string);
        attempts.push(sent);
        state.messages.push({
          id: state.messages.length + 1,
          type: 'human',
          data: { content: sent.body, id: sent.request_id },
        });
        state.messages.push({
          id: state.messages.length + 1,
          type: 'ai',
          data: { content: 'Accepted ' + attempts.length },
        });
      }
      return json(state);
    }),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  for (let index = 1; index <= 2; index++) {
    fireEvent.change(input, { target: { value: 'Same deliberate request' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('Accepted ' + index);
  }
  expect(attempts).toHaveLength(2);
  expect(attempts[0].request_id).not.toBe(attempts[1].request_id);
  expect(screen.getAllByText('Same deliberate request')).toHaveLength(2);
});

it('keeps an unconfirmed submission and reuses the same request UUID on retry', async () => {
  const attempts: { request_id: string; body: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, options?: RequestInit) => {
      if (path.endsWith('/config'))
        return json({
          model: 'device model',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/conversations')) return json({ id });
      if (path.endsWith('/send')) {
        attempts.push(JSON.parse(options!.body as string));
        return attempts.length === 1
          ? json({ detail: 'Connection lost; check receipts.' }, 503)
          : json(snapshot);
      }
      return json(snapshot);
    }),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.change(input, { target: { value: 'Create a task' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByText('Connection lost; check receipts.');
  expect(input).toHaveValue('');
  expect(screen.getByText('Create a task')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry send' }));
  await waitFor(() => expect(attempts).toHaveLength(2));
  expect(attempts[0].request_id).toBe(attempts[1].request_id);
  await waitFor(() => expect(input).toHaveValue(''));
});

it('ignores a history read arriving during submission and prevents a second Enter send', async () => {
  let releaseSend!: (value: Response) => void;
  let releaseRead!: (value: Response) => void;
  let sends = 0;
  localStorage.setItem('smith-conversation', id);
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) => {
      if (path.endsWith('/config'))
        return json({
          model: 'device model',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/send')) {
        sends++;
        return new Promise<Response>((resolve) => {
          releaseSend = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        releaseRead = resolve;
      });
    }),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.change(input, { target: { value: 'Create once' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(sends).toBe(1));
  await act(async () => releaseRead(await json(snapshot)));
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(sends).toBe(1);
  await act(async () => releaseSend(await json(snapshot)));
});

it('keeps completed tool receipts beside their original turn before later replies', async () => {
  localStorage.setItem('smith-conversation', id);
  const state = {
    ...snapshot,
    messages: [
      { type: 'human', data: { content: 'Create the first task' } },
      { type: 'ai', data: { content: '', tool_calls: [{ id: 'first-call' }] } },
      { type: 'tool', data: { content: 'created' } },
      { type: 'ai', data: { content: 'The first task is ready.' } },
      { type: 'human', data: { content: 'What next?' } },
      {
        type: 'ai',
        data: { content: 'Latest reply stays after the receipt.' },
      },
    ],
    actions: [
      {
        id: 'first-action',
        call_id: 'first-call',
        name: 'First task receipt',
        status: 'completed',
        arguments: { title: 'First task' },
        result: null,
        expires_at: '2099-01-01T00:00:00Z',
      },
    ],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      json(
        path.endsWith('/config')
          ? { model: 'device model', profile: 'company', region: 'us-east-1' }
          : path.endsWith('/tools')
            ? { servers: [] }
            : state,
      ),
    ),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  await screen.findByText('Latest reply stays after the receipt.');
  const text = screen.getByLabelText('Assistant conversation').textContent!;
  expect(text.indexOf('First task receipt')).toBeLessThan(
    text.indexOf('The first task is ready.'),
  );
  expect(text.indexOf('The first task is ready.')).toBeLessThan(
    text.indexOf('Latest reply'),
  );
  expect(screen.getAllByText('First task receipt')).toHaveLength(1);
});

it('sends visible interim words immediately with Enter, hides Send, and ignores late speech', async () => {
  installSpeechRecognition();
  const attempts: { body: string }[] = [];
  let resolveSend!: (value: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, options?: RequestInit) => {
      if (path.endsWith('/config'))
        return json({
          model: 'model',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/conversations')) return json({ id });
      if (path.endsWith('/send')) {
        attempts.push(JSON.parse(options!.body as string));
        return new Promise<Response>((resolve) => {
          resolveSend = resolve;
        });
      }
      return json(snapshot);
    }),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
  const engine = FakeSpeechRecognition.instances.at(-1)!;
  const late = engine.onresult!;
  act(() => engine.result([['Create this task', false]]));
  expect(input).toHaveValue('Create this task');
  expect(input).toHaveFocus();
  expect(
    screen.queryByRole('button', { name: 'Send' }),
  ).not.toBeInTheDocument();
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(attempts).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() =>
    expect(attempts).toEqual([
      {
        body: 'Create this task',
        request_id: expect.any(String),
        confirm_all: false,
      },
    ]),
  );
  expect(engine.abort).toHaveBeenCalledOnce();
  expect(engine.stop).not.toHaveBeenCalled();
  await act(async () => resolveSend(await json(snapshot)));
  await waitFor(() => expect(input).toHaveValue(''));
  fireEvent.change(input, { target: { value: 'My next draft' } });
  act(() =>
    late({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'late correction' } }],
    }),
  );
  expect(input).toHaveValue('My next draft');
  expect(attempts).toHaveLength(1);
});

it('sends a typed draft during microphone startup and leaves blank Enter unsent', async () => {
  installSpeechRecognition();
  let sends = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) => {
      if (path.endsWith('/config'))
        return json({
          model: 'model',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/conversations')) return json({ id });
      if (path.endsWith('/send')) sends++;
      return json(snapshot);
    }),
  );
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
  const engine = FakeSpeechRecognition.instances.at(-1)!;
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(sends).toBe(0);
  expect(engine.abort).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'Send typed words' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(sends).toBe(1));
  expect(engine.abort).toHaveBeenCalledOnce();
});

it('retains the draft and allows recovery when stopping the microphone throws', async () => {
  installSpeechRecognition();
  const fetch = vi.fn((path: string) =>
    json(
      path.endsWith('/tools')
        ? { servers: [] }
        : { model: 'model', profile: 'company', region: 'us-east-1' },
    ),
  );
  vi.stubGlobal('fetch', fetch);
  render(<AssistantDock />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
  const engine = FakeSpeechRecognition.instances.at(-1)!;
  act(() => engine.result([['Keep these words', false]]));
  engine.abort.mockImplementationOnce(() => {
    throw new Error('Microphone could not stop');
  });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText('Microphone could not stop');
  expect(input).toHaveValue('Keep these words');
  expect(screen.getByRole('button', { name: 'Start dictation' })).toBeEnabled();
  expect(
    fetch.mock.calls.some(([path]) => path.includes('/conversations')),
  ).toBe(false);
});

it('refreshes new completed receipts once across POST and polling, ignoring restored history and unsuccessful actions', async () => {
  localStorage.setItem('smith-conversation', id);
  const refresh = vi.fn();
  function Page() {
    usePolling(refresh, { intervalMs: null });
    return null;
  }
  const action = (id: string, status: string) => ({
    id,
    name: id,
    status,
    arguments: {},
    result: null,
    expires_at: '2099-01-01T00:00:00Z',
  });
  let state = {
    ...snapshot,
    messages: [{ type: 'ai', data: { content: 'Restored history' } }],
    actions: [action('old', 'completed')],
  };
  let sends = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) => {
      if (path.endsWith('/config'))
        return json({
          model: 'model',
          profile: 'company',
          region: 'us-east-1',
        });
      if (path.endsWith('/tools')) return json({ servers: [] });
      if (path.endsWith('/send')) {
        sends++;
        state = {
          ...state,
          actions: [
            ...state.actions,
            action('new-' + sends, sends === 1 ? 'completed' : 'uncertain'),
          ],
        };
      }
      return json(state);
    }),
  );
  render(
    <PageRefreshProvider>
      <Page />
      <AssistantDock />
    </PageRefreshProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Agent Smith' }));
  await screen.findByText('Restored history');
  expect(refresh).not.toHaveBeenCalled();
  const input = screen.getByRole('textbox', { name: 'Message Agent Smith' });
  fireEvent.change(input, { target: { value: 'Change something' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  await waitFor(() => expect(input).toHaveValue(''));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1600));
  });
  expect(refresh).toHaveBeenCalledOnce();
  fireEvent.change(input, { target: { value: 'Uncertain request' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText('Outcome unconfirmed');
  expect(refresh).toHaveBeenCalledOnce();
});
