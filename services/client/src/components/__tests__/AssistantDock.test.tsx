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
