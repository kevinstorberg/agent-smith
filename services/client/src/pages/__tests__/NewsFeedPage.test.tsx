import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  type NewsFeedPage as FeedPage,
  type NewsFeedUpdate,
} from '../../api';
import { renderWithProviders } from '../../test-utils';
import { NewsFeedPage } from '../NewsFeedPage';

vi.mock('../../api', () => ({
  api: { newsFeed: { read: vi.fn(), post: vi.fn() } },
}));

function update(
  id: number,
  overrides: Partial<NewsFeedUpdate> = {},
): NewsFeedUpdate {
  return {
    id,
    body: `Update ${id}`,
    author: 'codex',
    kind: 'progress',
    project: '',
    handoff_to: '',
    request_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    created_at: '2026-12-08T12:00:00Z',
    ...overrides,
  };
}

function page(items: NewsFeedUpdate[], before?: number, offset = 0): FeedPage {
  const matches = items
    .filter((item) => before === undefined || item.id < before)
    .sort((a, b) => b.id - a.id);
  const shown = matches.slice(offset, offset + 20);
  return {
    items: shown,
    total: matches.length,
    next_after_id: shown[0]?.id ?? 0,
    next_before_id: shown.at(-1)?.id ?? null,
    has_more: matches.length > offset + 20,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let updates: NewsFeedUpdate[];
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.clearAllMocks();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  updates = Array.from({ length: 60 }, (_, index) => update(index + 1));
  vi.mocked(api.newsFeed.read).mockImplementation(async (before, offset) =>
    page(updates, before, offset),
  );
  vi.mocked(api.newsFeed.post).mockImplementation(async (input) => {
    const posted = update(updates.length + 1, { ...input, author: 'user' });
    updates.push(posted);
    return posted;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pane = () => screen.getByRole('region', { name: 'News feed updates' });
const input = () => screen.getByRole('textbox', { name: 'Update' });
const post = () => screen.getByRole('button', { name: 'Post update' });
const cards = () => within(pane()).queryAllByRole('article');
async function tick(milliseconds = 3_000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}
async function renderFeed() {
  const view = renderWithProviders(<NewsFeedPage />);
  await screen.findByText('Update 60');
  return view;
}

describe('NewsFeedPage', () => {
  it('jumps directly to numbered pages with real totals and chronological messages', async () => {
    await renderFeed();
    expect(screen.getByText('Showing 1–20 of 60')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '3' }));
    await screen.findByText('Showing 41–60 of 60');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith(61, 40);
    expect(cards()[0]).toHaveTextContent('Update 1');
    expect(cards().at(-1)!).toHaveTextContent('Update 20');
    updates.push(update(61));
    await tick();
    expect(screen.getByText('Showing 41–60 of 60')).toBeVisible();
    expect(cards()[0]).toHaveTextContent('Update 1');
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    await screen.findByText('Showing 1–20 of 60');
    expect(cards()[0]).toHaveTextContent('Update 41');
    expect(cards().at(-1)!).toHaveTextContent('Update 60');
  });

  it('shows the latest twenty updates with full dates and safe clickable Markdown', async () => {
    updates[59] = update(60, {
      kind: 'handoff',
      project: 'agent-smith',
      handoff_to: 'claude',
      body: 'Read [the PR](https://github.com/example/repo/pull/1). ![diagram](https://example.com/image.png) <script>unsafe()</script> [unsafe](javascript:alert(1))',
    });
    renderWithProviders(<NewsFeedPage />);
    const link = await screen.findByRole('link', { name: 'the PR' });
    expect(link).toHaveAttribute(
      'href',
      'https://github.com/example/repo/pull/1',
    );
    expect(cards()).toHaveLength(20);
    expect(cards().at(-1)!.querySelector('time')).toHaveTextContent('2026');
    expect(cards().at(-1)!.querySelector('time')).toHaveAttribute(
      'datetime',
      updates[59].created_at,
    );
    expect(screen.getByText('Project: agent-smith')).toBeInTheDocument();
    expect(screen.getByText('Hand off to: claude')).toBeInTheDocument();
    expect(pane().querySelector('img')).toBeNull();
    expect(pane().querySelector('script')).toBeNull();
    expect(screen.getByText('unsafe').closest('a')).not.toHaveAttribute(
      'href',
      'javascript:alert(1)',
    );
    expect(screen.queryByText('Update 40')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Close|New Room/ }),
    ).not.toBeInTheDocument();
  });

  it('keeps older and newer pages pinned while fresh updates arrive', async () => {
    await renderFeed();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Update 40');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith(61, 20);
    updates.push(update(61));
    await tick();
    expect(cards().at(-1)!).toHaveTextContent('Update 40');
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('Update 60');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith(61, 0);
    expect(screen.queryByText('Update 61')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to latest' }));
    await screen.findByText('Update 61');
    expect(cards()).toHaveLength(20);
    expect(cards().at(-1)!).toHaveTextContent('Update 61');
    expect(pane()).toHaveFocus();
  });

  it('automatically follows latest updates only at the bottom with an empty draft', async () => {
    await renderFeed();
    updates.push(update(61));
    await tick();
    expect(cards().at(-1)!).toHaveTextContent('Update 61');
    fireEvent.scroll(pane(), { target: { scrollTop: 250 } });
    updates.push(update(62));
    await tick();
    expect(cards().at(-1)!).toHaveTextContent('Update 61');
    expect(pane().scrollTop).toBe(250);
    fireEvent.click(screen.getByRole('button', { name: 'New updates' }));
    await screen.findByText('Update 62');
    expect(pane().scrollTop).toBe(1000);
    fireEvent.change(input(), { target: { value: 'An unfinished update' } });
    updates.push(update(63));
    await tick();
    expect(screen.queryByText('Update 63')).not.toBeInTheDocument();
    expect(input()).toHaveValue('An unfinished update');
    fireEvent.click(screen.getByRole('button', { name: 'New updates' }));
    await screen.findByText('Update 63');
    expect(input()).toHaveValue('An unfinished update');
  });

  it('rejects a delayed poll after navigation and a delayed history page after returning to latest', async () => {
    await renderFeed();
    const stalePoll = deferred<FeedPage>();
    vi.mocked(api.newsFeed.read).mockReturnValueOnce(stalePoll.promise);
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Update 40');
    await act(async () => {
      stalePoll.resolve(page([...updates, update(61)]));
    });
    expect(cards().at(-1)!).toHaveTextContent('Update 40');
    const staleHistory = deferred<FeedPage>();
    vi.mocked(api.newsFeed.read).mockReturnValueOnce(staleHistory.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to latest' }));
    await screen.findByText('Update 60');
    await act(async () => {
      staleHistory.resolve(page(updates, 61, 40));
    });
    expect(cards().at(-1)!).toHaveTextContent('Update 60');
  });

  it('never rolls a latest snapshot backward', async () => {
    await renderFeed();
    updates.push(update(61));
    await tick();
    expect(cards().at(-1)!).toHaveTextContent('Update 61');
    vi.mocked(api.newsFeed.read).mockResolvedValueOnce(
      page(updates.slice(0, 60)),
    );
    await tick();
    expect(cards().at(-1)!).toHaveTextContent('Update 61');
  });

  it('pauses after three failed refreshes, preserves updates, and resumes on Retry', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    await act(async () => {
      renderWithProviders(<NewsFeedPage />);
    });
    expect(screen.getByText('Update 60')).toBeInTheDocument();
    vi.mocked(api.newsFeed.read).mockRejectedValue(
      new Error('Service unavailable'),
    );
    await tick();
    await tick();
    await tick();
    expect(screen.getByText('Updates paused')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Service unavailable');
    expect(cards()).toHaveLength(20);
    const attempts = vi.mocked(api.newsFeed.read).mock.calls.length;
    await tick(12_000);
    expect(api.newsFeed.read).toHaveBeenCalledTimes(attempts);
    vi.mocked(api.newsFeed.read).mockImplementation(async (before, offset) =>
      page(updates, before, offset),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(screen.getByText('Live updates')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await tick();
    expect(api.newsFeed.read).toHaveBeenCalledTimes(attempts + 2);
  });

  it('retains the page when a history read fails and retries the same bound', async () => {
    await renderFeed();
    vi.mocked(api.newsFeed.read).mockRejectedValueOnce(new Error('Offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('button', { name: 'Retry page' });
    expect(cards().at(-1)!).toHaveTextContent('Update 60');
    fireEvent.click(screen.getByRole('button', { name: 'Retry page' }));
    await screen.findByText('Update 40');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith(61, 20);
  });

  it('requires a handoff target and publishes the normalized payload with a UUID', async () => {
    await renderFeed();
    fireEvent.click(screen.getByText('Post details'));
    fireEvent.change(screen.getByLabelText('Update type'), {
      target: { value: 'handoff' },
    });
    fireEvent.change(input(), {
      target: { value: '  Please investigate the cache.  ' },
    });
    expect(post()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Project (optional)'), {
      target: { value: ' agent-smith ' },
    });
    fireEvent.change(screen.getByLabelText('Hand off to'), {
      target: { value: ' claude ' },
    });
    fireEvent.click(post());
    await screen.findByText('Update published.');
    expect(api.newsFeed.post).toHaveBeenCalledWith({
      body: 'Please investigate the cache.',
      kind: 'handoff',
      project: 'agent-smith',
      handoff_to: 'claude',
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(input()).toHaveValue('');
    expect(
      await screen.findByText('Please investigate the cache.'),
    ).toBeInTheDocument();
  });

  it('reuses the UUID for ambiguous retries with the same normalized payload', async () => {
    await renderFeed();
    vi.mocked(api.newsFeed.post).mockRejectedValue(
      new Error('The response timed out'),
    );
    fireEvent.change(input(), { target: { value: '  A useful discovery  ' } });
    fireEvent.click(post());
    await screen.findByRole('alert');
    const first = vi.mocked(api.newsFeed.post).mock.calls[0][0];
    fireEvent.change(input(), { target: { value: 'A useful discovery' } });
    fireEvent.click(post());
    await waitFor(() => expect(api.newsFeed.post).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(post()).toBeEnabled());
    expect(vi.mocked(api.newsFeed.post).mock.calls[1][0]).toEqual(first);
    fireEvent.click(screen.getByText('Post details'));
    fireEvent.change(screen.getByLabelText('Project (optional)'), {
      target: { value: 'Another project' },
    });
    fireEvent.click(post());
    await waitFor(() => expect(api.newsFeed.post).toHaveBeenCalledTimes(3));
    expect(vi.mocked(api.newsFeed.post).mock.calls[2][0].request_id).not.toBe(
      first.request_id,
    );
  });

  it('separates successful publication from a failed subsequent refresh', async () => {
    await renderFeed();
    vi.mocked(api.newsFeed.read).mockRejectedValueOnce(
      new Error('Refresh unavailable'),
    );
    fireEvent.change(input(), { target: { value: 'Confirmed update' } });
    fireEvent.click(post());
    await screen.findByText('Update published.');
    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh');
    expect(screen.getByRole('alert')).not.toHaveTextContent(
      'draft is unchanged',
    );
    expect(input()).toHaveValue('');
    expect(api.newsFeed.post).toHaveBeenCalledTimes(1);
  });

  it('returns to latest after publishing from history and includes intervening agent updates', async () => {
    await renderFeed();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Update 40');
    const pending = deferred<NewsFeedUpdate>();
    vi.mocked(api.newsFeed.post).mockReturnValueOnce(pending.promise);
    fireEvent.change(input(), { target: { value: 'My update' } });
    fireEvent.click(post());
    expect(input()).toBeDisabled();
    expect(screen.getByLabelText('Update type')).toBeDisabled();
    updates.push(
      update(61, { body: 'An intervening agent update' }),
      update(62, { body: 'My update', author: 'user' }),
    );
    await act(async () => {
      pending.resolve(updates[61]);
    });
    await screen.findByText('My update');
    expect(screen.getByText('An intervening agent update')).toBeInTheDocument();
    expect(screen.getByText('Showing 1–20 of 62')).toBeInTheDocument();
    expect(cards()).toHaveLength(20);
    expect(pane()).toHaveFocus();
  });

  it('pauses polling while hidden and cleans up after unmount', async () => {
    const view = await renderFeed();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    const attempts = vi.mocked(api.newsFeed.read).mock.calls.length;
    await tick(9_000);
    expect(api.newsFeed.read).toHaveBeenCalledTimes(attempts);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    await tick();
    expect(api.newsFeed.read).toHaveBeenCalledTimes(attempts + 1);
    view.unmount();
    await tick(9_000);
    expect(api.newsFeed.read).toHaveBeenCalledTimes(attempts + 1);
  });

  it('rejects malformed cursor pages without replacing the current view', async () => {
    await renderFeed();
    vi.mocked(api.newsFeed.read).mockResolvedValueOnce({
      ...page(updates),
      next_after_id: 999,
    });
    await tick();
    expect(screen.getByRole('alert')).toHaveTextContent('invalid page');
    expect(cards().at(-1)!).toHaveTextContent('Update 60');
  });

  it('shows an empty feed and recovers from an initial read failure', async () => {
    updates = [];
    vi.mocked(api.newsFeed.read).mockRejectedValueOnce(new Error('Offline'));
    renderWithProviders(<NewsFeedPage />);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('No updates yet. Share what you’re working on.');
    expect(
      screen.queryByRole('navigation', { name: 'Pagination' }),
    ).not.toBeInTheDocument();
  });
});
