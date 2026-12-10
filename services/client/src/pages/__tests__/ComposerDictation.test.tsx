import { messagePage } from '../../test-utils/chatPage';
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  type ChatMessage,
  type ChatMessagePage,
  type ChatRoom,
  type NewsFeedUpdate,
} from '../../api';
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
      page: vi.fn(),
      config: vi.fn(),
      postMessage: vi.fn(),
      stop: vi.fn(),
      reopen: vi.fn(),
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
function chatMessage(id: number, body: string, roomId = room.id): ChatMessage {
  return {
    id,
    room_id: roomId,
    body,
    author: 'user',
    created_at: room.created_at,
  };
}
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
  vi.resetAllMocks();
  installSpeechRecognition();
  vi.mocked(api.chat.list).mockResolvedValue({
    items: [room, other],
    total: 2,
  });
  vi.mocked(api.chat.page).mockImplementation(async (id) =>
    messagePage({
      room: id === 1 ? room : other,
      messages: [],
      last_message_id: 0,
      has_more: false,
    }),
  );
  vi.mocked(api.chat.config).mockResolvedValue({ participants: [] });
  vi.mocked(api.chat.reopen).mockResolvedValue(room);
  vi.mocked(api.chat.postMessage).mockImplementation(async (id, body) =>
    chatMessage(1, body, id),
  );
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
  it('ignores a closed snapshot started during reopen without advancing the message cursor', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const closed = {
      ...room,
      state: 'closed' as const,
      closed_at: room.created_at,
    };
    const first = chatMessage(1, 'First message');
    const second = chatMessage(2, 'Arrived while reopening');
    let finishRead!: (value: ChatMessagePage) => void;
    let finishReopen!: (value: typeof room) => void;
    vi.mocked(api.chat.page)
      .mockResolvedValueOnce(
        messagePage({
          room: closed,
          messages: [first],
          last_message_id: 1,
          has_more: false,
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishRead = resolve;
        }),
      )
      .mockResolvedValue(
        messagePage({
          room,
          messages: [second],
          last_message_id: 2,
          has_more: false,
        }),
      );
    vi.mocked(api.chat.reopen).mockReturnValueOnce(
      new Promise((resolve) => {
        finishReopen = resolve;
      }),
    );
    renderWithProviders(<ChatPage />);
    const reopen = await screen.findByRole('button', { name: 'Reopen room' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    fireEvent.click(reopen);
    expect(api.chat.page).toHaveBeenLastCalledWith(room.id, {});
    await act(async () => finishReopen(room));
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
    await act(async () =>
      finishRead(
        messagePage({
          room: closed,
          messages: [second],
          last_message_id: 2,
          has_more: false,
        }),
      ),
    );
    expect(
      screen.queryByRole('button', { name: 'Reopen room' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(api.chat.page).toHaveBeenLastCalledWith(room.id, {});
    expect(screen.getByText(second.body)).toBeVisible();
  });
  it('reopens the same room with its history and draft, then permits dictation and posting', async () => {
    let current: ChatRoom = room;
    const history = chatMessage(1, 'Earlier history');
    vi.mocked(api.chat.page).mockImplementation(async () =>
      messagePage({
        room: current,
        messages: [history],
        last_message_id: 1,
        has_more: false,
      }),
    );
    vi.mocked(api.chat.stop).mockImplementation(async () => {
      current = { ...current, state: 'closed', closed_at: room.created_at };
      return current;
    });
    vi.mocked(api.chat.reopen).mockImplementation(async () => {
      current = { ...current, state: 'open', closed_at: null };
      return current;
    });
    vi.mocked(api.chat.postMessage).mockImplementation(async (id, body) =>
      chatMessage(2, body, id),
    );
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderWithProviders(<ChatPage />);
    await screen.findByText('Earlier history');
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(input, { target: { value: 'Keep my draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Stop Agent Access' }));
    const reopen = await screen.findByRole('button', { name: 'Reopen room' });
    expect(input).toBeDisabled();
    expect(input).toHaveValue('Keep my draft');
    fireEvent.click(reopen);
    await waitFor(() => expect(input).toBeEnabled());
    expect(api.chat.reopen).toHaveBeenCalledExactlyOnceWith(room.id);
    expect(screen.getByText('Earlier history')).toBeVisible();
    expect(input).toHaveValue('Keep my draft');
    expect(api.chat.postMessage).not.toHaveBeenCalled();
    expect(window.confirm).toHaveBeenCalledOnce();
    start();
    act(() => engine().result([['and continue', false]]));
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(api.chat.postMessage).toHaveBeenCalledExactlyOnceWith(
        room.id,
        'Keep my draft and continue',
      ),
    );
    expect(screen.getByText('Earlier history')).toBeVisible();
  });

  it('keeps a failed reopen retryable without changing history', async () => {
    const closed = {
      ...room,
      state: 'closed' as const,
      closed_at: room.created_at,
    };
    vi.mocked(api.chat.page).mockResolvedValue(
      messagePage({
        room: closed,
        messages: [chatMessage(1, 'Retained history')],
        last_message_id: 1,
        has_more: false,
      }),
    );
    vi.mocked(api.chat.reopen)
      .mockRejectedValueOnce(new Error('Reopen interrupted'))
      .mockResolvedValueOnce(room);
    renderWithProviders(<ChatPage />);
    const reopen = await screen.findByRole('button', { name: 'Reopen room' });
    await act(async () => {
      fireEvent.click(reopen);
    });
    expect(reopen).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled();
    expect(screen.getByText('Retained history')).toBeVisible();
    fireEvent.click(reopen);
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled(),
    );
    expect(api.chat.reopen).toHaveBeenCalledTimes(2);
    expect(api.chat.postMessage).not.toHaveBeenCalled();
  });

  it('ignores a delayed reopen after selecting another room', async () => {
    const closed = {
      ...room,
      state: 'closed' as const,
      closed_at: room.created_at,
    };
    vi.mocked(api.chat.page).mockImplementation(async (id) =>
      messagePage({
        room: id === 1 ? closed : other,
        messages: [],
        last_message_id: 0,
        has_more: false,
      }),
    );
    let finish!: (value: typeof room) => void;
    vi.mocked(api.chat.reopen).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderWithProviders(<ChatPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reopen room' }));
    fireEvent.click(screen.getByRole('button', { name: /Second room/ }));
    await screen.findByRole('heading', { name: 'Second room' });
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(input, { target: { value: 'Current room draft' } });
    await act(async () => finish(room));
    expect(screen.getByRole('heading', { name: 'Second room' })).toBeVisible();
    expect(input).toHaveValue('Current room draft');
    expect(
      screen.queryByRole('button', { name: 'Reopen room' }),
    ).not.toBeInTheDocument();
  });
  it('sends the visible speech once through the guarded form and ignores late speech', async () => {
    let resolve!: (value: ChatMessage) => void;
    vi.mocked(api.chat.postMessage).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    renderWithProviders(<ChatPage />);
    await screen.findByRole('textbox', { name: 'Message' });
    const input = screen.getByLabelText('Message');
    fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
    const engine = FakeSpeechRecognition.instances.at(-1)!;
    const late = engine.onresult!;
    act(() => engine.result([['Visible speech', false]]));
    expect(input).toHaveValue('Visible speech');
    expect(input).toHaveFocus();
    expect(
      screen.queryByRole('button', { name: 'Send' }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(api.chat.postMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.submit(input.closest('form')!);
    expect(api.chat.postMessage).toHaveBeenCalledExactlyOnceWith(
      room.id,
      'Visible speech',
    );
    expect(engine.abort).toHaveBeenCalledOnce();
    expect(engine.stop).not.toHaveBeenCalled();
    await act(async () => resolve(chatMessage(21, 'Visible speech')));
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: 'Next draft' } });
    act(() =>
      late({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: 'Late words' } }],
      }),
    );
    expect(input).toHaveValue('Next draft');
  });

  it('releases the submission guard after microphone and network failures so the draft can be retried', async () => {
    vi.mocked(api.chat.postMessage)
      .mockRejectedValueOnce(new Error('Send failed'))
      .mockResolvedValueOnce(chatMessage(22, 'Retain my draft'));
    renderWithProviders(<ChatPage />);
    await screen.findByRole('textbox', { name: 'Message' });
    const input = screen.getByLabelText('Message');
    fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
    const engine = FakeSpeechRecognition.instances.at(-1)!;
    act(() => engine.result([['Retain my draft', false]]));
    engine.abort.mockImplementationOnce(() => {
      throw new Error('Stop failed');
    });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(api.chat.postMessage).not.toHaveBeenCalled();
    expect(input).toHaveValue('Retain my draft');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input).toBeEnabled());
    expect(api.chat.postMessage).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('Retain my draft');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(api.chat.postMessage).toHaveBeenCalledTimes(2);
  });

  it('sends the visible Chat draft with Enter during manual-stop finalization', async () => {
    renderWithProviders(<ChatPage />);
    const input = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(input, { target: { value: 'Typed first' } });
    start();
    act(() => engine().onstart?.());
    act(() => engine().result([['Spoken next', false]]));
    expect(input).toHaveValue('Typed first Spoken next');
    expect(api.chat.postMessage).not.toHaveBeenCalled();
    expect(
      screen.queryByRole('button', { name: 'Send' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop dictation' }));
    expect(engine().stop).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole('button', { name: 'Send' }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(api.chat.postMessage).toHaveBeenCalledExactlyOnceWith(
        1,
        'Typed first Spoken next',
      ),
    );
    expect(engine().abort).toHaveBeenCalledOnce();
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
    expect(
      screen.queryByRole('button', { name: 'Post update' }),
    ).not.toBeInTheDocument();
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
