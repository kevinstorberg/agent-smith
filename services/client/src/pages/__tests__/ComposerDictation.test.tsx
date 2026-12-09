import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type NewsFeedUpdate } from '../../api';
import { renderWithProviders } from '../../test-utils';
import {
  FakeSpeechRecognition,
  installSpeechRecognition,
} from '../../test-utils/FakeSpeechRecognition';
import { ChatPage } from '../ChatPage';
import { NewsFeedPage } from '../NewsFeedPage';

vi.mock('../../api', () => ({
  api: {
    chat: {
      list: vi.fn(),
      get: vi.fn(),
      config: vi.fn(),
      postMessage: vi.fn(),
      stop: vi.fn(),
    },
    newsFeed: { read: vi.fn(), post: vi.fn() },
  },
}));

const room = {
  id: 1,
  topic: 'First room',
  context: '',
  state: 'open' as const,
  created_at: '2026-12-09T00:00:00Z',
  updated_at: '2026-12-09T00:00:00Z',
  closed_at: null,
};
const other = { ...room, id: 2, topic: 'Second room' };
const update: NewsFeedUpdate = {
  id: 1,
  author: 'user',
  body: 'New update',
  kind: 'progress',
  project: '',
  handoff_to: '',
  request_id: '00000000-0000-4000-8000-000000000001',
  created_at: room.created_at,
};
const start = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
const engine = () => FakeSpeechRecognition.instances.at(-1)!;
function finish(text: string) {
  act(() => {
    engine().result([[text, true]]);
    engine().onend?.();
  });
}

beforeEach(() => {
  document.cookie = 'agent-smith.ui.v1=; Path=/; Max-Age=0';
  vi.clearAllMocks();
  installSpeechRecognition();
  vi.mocked(api.chat.list).mockResolvedValue({
    items: [room, other],
    total: 2,
  });
  vi.mocked(api.chat.get).mockImplementation(async (id) => ({
    room: id === 1 ? room : other,
    messages: [],
    last_message_id: 0,
    has_more: false,
  }));
  vi.mocked(api.chat.config).mockResolvedValue({ participants: [] });
  vi.mocked(api.chat.postMessage).mockImplementation(async (id, body) => ({
    id: 1,
    room_id: id,
    body,
    author: 'user',
    created_at: room.created_at,
  }));
  vi.mocked(api.newsFeed.read).mockResolvedValue({
    items: [],
    total: 0,
    next_after_id: 0,
    next_before_id: null,
    has_more: false,
  });
  vi.mocked(api.newsFeed.post).mockImplementation(async (input) => ({
    ...update,
    ...input,
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('composer dictation', () => {
  it('requires review and explicit Send after Chat dictation', async () => {
    renderWithProviders(<ChatPage />);
    const input = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(input, { target: { value: 'Typed first' } });
    start();
    act(() => engine().onstart?.());
    act(() => engine().result([['Spoken next', true]]));
    expect(input).toHaveValue('Typed first Spoken next');
    expect(api.chat.postMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop dictation' }));
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    act(() => engine().onend?.());
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(api.chat.postMessage).toHaveBeenCalledExactlyOnceWith(
        1,
        'Typed first Spoken next',
      ),
    );
  });

  it('aborts old-room recognition and rejects late words after switching rooms', async () => {
    renderWithProviders(<ChatPage />);
    await screen.findByRole('textbox', { name: 'Message' });
    start();
    const old = engine();
    const late = old.onresult!;
    fireEvent.click(screen.getByRole('button', { name: /Second room/ }));
    await screen.findByRole('heading', { name: 'Second room' });
    expect(old.abort).toHaveBeenCalledOnce();
    start();
    act(() =>
      late({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: 'Old room words' } }],
      }),
    );
    finish('Second room words');
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Second room words',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(api.chat.postMessage).toHaveBeenCalledExactlyOnceWith(
        2,
        'Second room words',
      ),
    );
  });

  it('stops dictation when the Chat room closes', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.chat.stop).mockResolvedValue({ ...room, state: 'closed' });
    renderWithProviders(<ChatPage />);
    await screen.findByRole('textbox', { name: 'Message' });
    start();
    const microphone = engine();
    fireEvent.click(screen.getByRole('button', { name: 'Stop Agent Access' }));
    await screen.findByRole('button', { name: 'Agent Access Stopped' });
    expect(microphone.abort).toHaveBeenCalledOnce();
    expect(
      screen.getByRole('button', { name: 'Start dictation' }),
    ).toBeDisabled();
    expect(api.chat.postMessage).not.toHaveBeenCalled();
  });

  it('keeps News Feed dictation editable across a failed post and reuses the retry receipt', async () => {
    vi.mocked(api.newsFeed.post).mockRejectedValueOnce(
      new Error('Reply interrupted'),
    );
    renderWithProviders(<NewsFeedPage />);
    await screen.findByText(/No updates yet/);
    const input = screen.getByRole('textbox', { name: 'Update' });
    fireEvent.change(input, { target: { value: 'Typed update' } });
    start();
    expect(screen.getByRole('button', { name: 'Post update' })).toBeDisabled();
    expect(api.newsFeed.post).not.toHaveBeenCalled();
    finish('and spoken detail');
    fireEvent.click(screen.getByRole('button', { name: 'Post update' }));
    await screen.findByRole('alert');
    expect(input).toHaveValue('Typed update and spoken detail');
    fireEvent.click(screen.getByRole('button', { name: 'Post update' }));
    await screen.findByText('Update published.');
    const calls = vi.mocked(api.newsFeed.post).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toEqual(calls[1][0]);
    expect(calls[0][0].body).toBe('Typed update and spoken detail');
  });

  it('buffers new feed posts while listening even before final words arrive', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderWithProviders(<NewsFeedPage />);
    await screen.findByText(/No updates yet/);
    start();
    act(() => engine().onstart?.());
    vi.mocked(api.newsFeed.read).mockResolvedValue({
      items: [update],
      total: 1,
      next_after_id: 1,
      next_before_id: 1,
      has_more: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(3_500));
    expect(screen.getByRole('button', { name: 'New updates' })).toBeVisible();
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Update' })).toHaveValue('');
    finish('My spoken draft');
    expect(screen.getByRole('textbox', { name: 'Update' })).toHaveValue(
      'My spoken draft',
    );
    expect(api.newsFeed.post).not.toHaveBeenCalled();
  });

  it('checks the live scroll position before a delayed scroll event arrives', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderWithProviders(<NewsFeedPage />);
    await screen.findByText(/No updates yet/);
    const feed = screen.getByRole('region', { name: 'News feed updates' });
    Object.defineProperties(feed, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 200 },
    });
    feed.scrollTop = 180;
    vi.mocked(api.newsFeed.read).mockResolvedValue({
      items: [update],
      total: 1,
      next_after_id: 1,
      next_before_id: 1,
      has_more: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(3_500));
    expect(screen.getByRole('button', { name: 'New updates' })).toBeVisible();
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
  });
});
