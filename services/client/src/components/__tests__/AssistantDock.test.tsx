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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(
    fetch.mock.calls.every(
      ([path]) => path.endsWith('/config') || path.endsWith('/tools'),
    ),
  ).toBe(true);
});

it('keeps an uncertain send draft and reuses the same request UUID on retry', async () => {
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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Smith' });
  fireEvent.change(input, { target: { value: 'Create a task' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByText('Connection lost; check receipts.');
  expect(input).toHaveValue('Create a task');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Smith' });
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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Smith' });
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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Smith' });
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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
  const input = screen.getByRole('textbox', { name: 'Message Smith' });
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
  fireEvent.click(screen.getByRole('button', { name: 'Ask Smith' }));
  await screen.findByText('Restored history');
  expect(refresh).not.toHaveBeenCalled();
  const input = screen.getByRole('textbox', { name: 'Message Smith' });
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
  await screen.findByText('uncertain');
  expect(refresh).toHaveBeenCalledOnce();
});
