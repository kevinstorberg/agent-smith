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
import {
  FakeSpeechRecognition,
  installSpeechRecognition,
} from '../../test-utils/FakeSpeechRecognition';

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

function page(
  items: NewsFeedUpdate[],
  before?: number,
  offset = 0,
  project = '',
): FeedPage {
  const matches = items
    .filter(
      (item) =>
        (before === undefined || item.id < before) &&
        (!project || item.project.toLowerCase() === project.toLowerCase()),
    )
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
  vi.mocked(api.newsFeed.read).mockImplementation(
    async ({ beforeId, offset, project } = {}) =>
      page(updates, beforeId, offset, project),
  );
  vi.mocked(api.newsFeed.post).mockImplementation(async (input) => {
    const posted = update(updates.length + 1, { ...input, author: 'user' });
    updates.push(posted);
    return posted;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pane = () => screen.getByRole('region', { name: 'News Feed' });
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

async function filterBy(project: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Filter by project' }), {
    target: { value: project },
  });
  await tick(350);
}

describe('NewsFeedPage', () => {
  it.each(['x', '😀'])(
    'counts and posts 300 %s characters after trimming',
    async (character) => {
      await renderFeed();
      fireEvent.change(input(), {
        target: { value: `  ${character.repeat(300)}  ` },
      });
      expect(screen.getByText('300 / 300 characters')).toBeVisible();
      expect(input()).toHaveAttribute('aria-invalid', 'false');
      expect(post()).toBeEnabled();
      fireEvent.click(post());
      await screen.findByText('Update published.');
      expect(api.newsFeed.post).toHaveBeenCalledWith(
        expect.objectContaining({ body: character.repeat(300) }),
      );
      expect(screen.getByText('0 / 300 characters')).toBeVisible();
    },
  );

  it.each(['x', '😀'])(
    'preserves an oversized %s draft and blocks click, Enter and direct submission',
    async (character) => {
      await renderFeed();
      const draft = character.repeat(301);
      fireEvent.change(input(), { target: { value: draft } });
      expect(screen.getByText('301 / 300 characters')).toBeVisible();
      expect(input()).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Shorten your update to 300 characters before posting.',
      );
      expect(post()).toBeDisabled();
      fireEvent.click(post());
      fireEvent.keyDown(input(), { key: 'Enter' });
      fireEvent.submit(input().closest('form')!);
      expect(api.newsFeed.post).not.toHaveBeenCalled();
      expect(input()).toHaveValue(draft);

      fireEvent.change(input(), { target: { value: character.repeat(300) } });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      fireEvent.keyDown(input(), { key: 'Enter' });
      await screen.findByText('Update published.');
      expect(api.newsFeed.post).toHaveBeenCalledOnce();
    },
  );

  it('keeps oversized dictated text editable and validates the latest speech snapshot', async () => {
    installSpeechRecognition();
    await renderFeed();
    fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
    const engine = FakeSpeechRecognition.instances.at(-1)!;
    act(() => engine.result([['x'.repeat(301), false]]));
    expect(screen.getByText('301 / 300 characters')).toBeVisible();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(api.newsFeed.post).not.toHaveBeenCalled();
    expect(engine.abort).not.toHaveBeenCalled();
    expect(input()).toHaveValue('x'.repeat(301));

    act(() => engine.result([['x'.repeat(300), false]]));
    fireEvent.keyDown(input(), { key: 'Enter' });
    await screen.findByText('Update published.');
    expect(api.newsFeed.post).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'x'.repeat(300) }),
    );
    expect(engine.abort).toHaveBeenCalledOnce();
  });

  it('validates a handoff before stopping dictation or submitting its visible text', async () => {
    installSpeechRecognition();
    await renderFeed();
    fireEvent.click(screen.getByText('Post details'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Update type' }), {
      target: { value: 'handoff' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
    const engine = FakeSpeechRecognition.instances.at(-1)!;
    act(() => engine.result([['Handoff update', false]]));
    const submitted = vi.fn();
    input().closest('form')!.addEventListener('submit', submitted);
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(submitted).not.toHaveBeenCalled();
    expect(api.newsFeed.post).not.toHaveBeenCalled();
    expect(engine.abort).not.toHaveBeenCalled();
    expect(input()).toHaveValue('Handoff update');
    fireEvent.change(screen.getByRole('textbox', { name: 'Hand off to' }), {
      target: { value: 'codex' },
    });
    fireEvent.keyDown(input(), { key: 'Enter' });
    await screen.findByText('Update published.');
    expect(submitted).toHaveBeenCalledOnce();
    expect(vi.mocked(api.newsFeed.post).mock.calls[0][0]).toMatchObject({
      body: 'Handoff update',
      kind: 'handoff',
      handoff_to: 'codex',
    });
    expect(engine.abort).toHaveBeenCalledOnce();
  });
  it('posts voiced text once, retains an uncertain receipt on retry, and ignores late speech', async () => {
    installSpeechRecognition();
    await renderFeed();
    vi.mocked(api.newsFeed.post).mockRejectedValueOnce(
      new Error('Uncertain publication'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
    const engine = FakeSpeechRecognition.instances.at(-1)!;
    const late = engine.onresult!;
    act(() => engine.result([['Visible update', false]]));
    expect(input()).toHaveValue('Visible update');
    expect(input()).toHaveFocus();
    expect(
      screen.queryByRole('button', { name: 'Post update' }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    expect(api.newsFeed.post).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    fireEvent.keyDown(input(), { key: 'Enter' });
    fireEvent.submit(input().closest('form')!);
    expect(api.newsFeed.post).toHaveBeenCalledTimes(1);
    expect(engine.abort).toHaveBeenCalledOnce();
    expect(engine.stop).not.toHaveBeenCalled();
    await screen.findByRole('alert');
    expect(input()).toHaveValue('Visible update');
    const original = vi.mocked(api.newsFeed.post).mock.calls[0][0];
    expect(original.body).toBe('Visible update');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await screen.findByText('Update published.');
    expect(vi.mocked(api.newsFeed.post).mock.calls[1][0]).toEqual(original);
    expect(input()).toHaveValue('');
    fireEvent.change(input(), { target: { value: 'Next update' } });
    act(() =>
      late({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: 'Late words' } }],
      }),
    );
    expect(input()).toHaveValue('Next update');
  });

  it('retains voiced text and releases its guard if stopping the microphone fails', async () => {
    installSpeechRecognition();
    await renderFeed();
    fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
    const engine = FakeSpeechRecognition.instances.at(-1)!;
    act(() => engine.result([['Keep this update', false]]));
    engine.abort.mockImplementationOnce(() => {
      throw new Error('Microphone could not stop');
    });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(api.newsFeed.post).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Microphone could not stop',
    );
    expect(input()).toHaveValue('Keep this update');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await screen.findByText('Update published.');
    expect(api.newsFeed.post).toHaveBeenCalledTimes(1);
  });
  it('filters all posts before pagination and keeps compose metadata independent', async () => {
    updates = updates.map((item) => ({
      ...item,
      project: item.id % 2 ? 'agent-smith' : 'other',
    }));
    await renderFeed();
    fireEvent.click(screen.getByText('Post details'));
    fireEvent.change(screen.getByLabelText('Project (optional)'), {
      target: { value: 'post-project' },
    });
    fireEvent.change(input(), { target: { value: 'My unsent draft' } });
    await filterBy(' agent-smith ');
    expect(screen.getByText('Showing 1–20 of 30')).toBeVisible();
    expect(cards()).toHaveLength(20);
    expect(
      cards().every((card) =>
        card.textContent!.includes('Project: agent-smith'),
      ),
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await screen.findByText('Showing 21–30 of 30');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({
      beforeId: 60,
      offset: 20,
      project: 'agent-smith',
    });
    expect(cards()[0]).toHaveTextContent('Update 1');
    expect(cards().at(-1)!).toHaveTextContent('Update 19');
    expect(input()).toHaveValue('My unsent draft');
    expect(screen.getByLabelText('Project (optional)')).toHaveValue(
      'post-project',
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Clear project filter' }),
    );
    await tick(350);
    expect(screen.getByText('Showing 1–20 of 60')).toBeVisible();
    expect(input()).toHaveValue('My unsent draft');
  });

  it('follows matching live updates while ignoring other project arrivals', async () => {
    updates = updates.map((item) => ({
      ...item,
      project: item.id % 2 ? 'target' : 'other',
    }));
    await renderFeed();
    await filterBy('target');
    updates.push(update(61, { project: 'other' }));
    await tick();
    expect(screen.getByText('Showing 1–20 of 30')).toBeVisible();
    expect(cards().at(-1)!).toHaveTextContent('Update 59');
    expect(
      screen.queryByRole('button', { name: 'New updates' }),
    ).not.toBeInTheDocument();
    updates.push(update(62, { project: 'target' }));
    await tick();
    expect(screen.getByText('Showing 1–20 of 31')).toBeVisible();
    expect(cards().at(-1)!).toHaveTextContent('Update 62');
    expect(cards()).toHaveLength(20);
    expect(
      screen.queryByRole('button', { name: 'New updates' }),
    ).not.toBeInTheDocument();
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({ project: 'target' });
  });

  it('resets history and newest-ID guards when switching to a lower-ID project', async () => {
    updates = updates.map((item) => ({
      ...item,
      project: item.id <= 25 ? 'older-project' : 'newer-project',
    }));
    await renderFeed();
    await filterBy('newer-project');
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await screen.findByText('Showing 21–35 of 35');
    await filterBy('older-project');
    expect(screen.getByText('Showing 1–20 of 25')).toBeVisible();
    expect(cards().at(-1)!).toHaveTextContent('Update 25');
    expect(
      screen.queryByRole('button', { name: 'Back to latest' }),
    ).not.toBeInTheDocument();
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({
      project: 'older-project',
    });
  });

  it.each([
    'latest success',
    'latest error',
    'history success',
    'history error',
  ])('rejects stale %s after switching projects', async (scenario) => {
    updates = updates.map((item) => ({
      ...item,
      project: item.id % 2 ? 'target' : 'other',
    }));
    await renderFeed();
    const pending = deferred<FeedPage>();
    vi.mocked(api.newsFeed.read).mockReturnValueOnce(pending.promise);
    if (scenario.startsWith('history'))
      fireEvent.click(screen.getByRole('button', { name: '2' }));
    else await tick();
    await filterBy('target');
    expect(screen.getByText('Showing 1–20 of 30')).toBeVisible();
    await act(async () => {
      if (scenario.endsWith('error'))
        pending.reject(new Error('Old project failed'));
      else
        pending.resolve(
          page(updates, 61, scenario.startsWith('history') ? 20 : 0),
        );
    });
    expect(screen.getByText('Showing 1–20 of 30')).toBeVisible();
    expect(
      cards().every((card) => card.textContent!.includes('Project: target')),
    ).toBe(true);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('refreshes the currently selected project when an older pending post completes', async () => {
    updates = updates.map((item) => ({
      ...item,
      project: item.id <= 30 ? 'first' : 'second',
    }));
    await renderFeed();
    await filterBy('first');
    fireEvent.click(screen.getByText('Post details'));
    fireEvent.change(screen.getByLabelText('Project (optional)'), {
      target: { value: 'first' },
    });
    fireEvent.change(input(), { target: { value: 'My first-project post' } });
    const pending = deferred<NewsFeedUpdate>();
    vi.mocked(api.newsFeed.post).mockReturnValueOnce(pending.promise);
    fireEvent.click(post());
    await filterBy('second');
    expect(input()).toHaveValue('My first-project post');
    const saved = update(61, {
      body: 'My first-project post',
      project: 'first',
      author: 'user',
    });
    updates.push(saved);
    await act(async () => pending.resolve(saved));
    await screen.findByText('Update published.');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({ project: 'second' });
    expect(screen.getByText('Showing 1–20 of 30')).toBeVisible();
    expect(
      cards().every((card) => card.textContent!.includes('Project: second')),
    ).toBe(true);
    expect(input()).toHaveValue('');
    expect(
      screen.getByRole('textbox', { name: 'Filter by project' }),
    ).toHaveValue('second');
  });

  it('retains an uncertain-post receipt across project filter changes', async () => {
    updates = updates.map((item) => ({ ...item, project: 'target' }));
    await renderFeed();
    vi.mocked(api.newsFeed.post).mockRejectedValue(
      new Error('Uncertain publication'),
    );
    fireEvent.change(input(), { target: { value: 'My unchanged post' } });
    fireEvent.click(post());
    await screen.findByRole('alert');
    const original = vi.mocked(api.newsFeed.post).mock.calls[0][0];
    await filterBy('target');
    expect(input()).toHaveValue('My unchanged post');
    fireEvent.click(post());
    await waitFor(() => expect(api.newsFeed.post).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.newsFeed.post).mock.calls[1][0]).toEqual(original);
  });

  it('keeps filter errors distinct from an empty project and retries the same query', async () => {
    await renderFeed();
    vi.mocked(api.newsFeed.read).mockRejectedValueOnce(
      new Error('Project read failed'),
    );
    await filterBy('missing');
    expect(screen.getByRole('alert')).toHaveTextContent('Project read failed');
    expect(
      screen.queryByText('No updates for this project.'),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('No updates for this project.');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({ project: 'missing' });
  });

  it('jumps directly to numbered pages with real totals and chronological messages', async () => {
    await renderFeed();
    expect(screen.getByText('Showing 1–20 of 60')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '3' }));
    await screen.findByText('Showing 41–60 of 60');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({
      beforeId: 61,
      offset: 40,
      project: '',
    });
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
      body: 'Read [the PR](https://github.com/example/repo/pull/1). ![diagram](https://example.com/image.png) <script>unsafe()</script> [unsafe](javascript:alert(1))\n\n<h3>HTML update</h3><p><strong>Styled news</strong></p>',
    });
    renderWithProviders(<NewsFeedPage />);
    const link = await screen.findByRole('link', { name: 'the PR' });
    expect(link).toHaveAttribute(
      'href',
      'https://github.com/example/repo/pull/1',
    );
    expect(cards()).toHaveLength(20);
    expect(
      screen.getByRole('heading', { name: 'HTML update', level: 3 }),
    ).toBeVisible();
    expect(
      cards().at(-1)!.querySelector('.message-content strong'),
    ).toHaveTextContent('Styled news');
    expect(cards().at(-1)!.querySelector('time')).toHaveTextContent('2026');
    expect(cards().at(-1)!.querySelector('time')).toHaveAttribute(
      'datetime',
      updates[59].created_at,
    );
    expect(screen.getByText('Project: agent-smith')).toBeInTheDocument();
    expect(screen.getByText('Hand off to: claude')).toBeInTheDocument();
    expect(pane().querySelector('img')).toBeNull();
    expect(pane().querySelector('script')).toBeNull();
    expect(
      screen.queryByRole('link', { name: 'unsafe' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Update 40')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Close|New Room/ }),
    ).not.toBeInTheDocument();
  });

  it('keeps older and newer pages pinned while fresh updates arrive', async () => {
    await renderFeed();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Update 40');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({
      beforeId: 61,
      offset: 20,
      project: '',
    });
    updates.push(update(61));
    await tick();
    expect(cards().at(-1)!).toHaveTextContent('Update 40');
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('Update 60');
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({
      beforeId: 61,
      offset: 0,
      project: '',
    });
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
    vi.mocked(api.newsFeed.read).mockImplementation(
      async ({ beforeId, offset, project } = {}) =>
        page(updates, beforeId, offset, project),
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
    expect(api.newsFeed.read).toHaveBeenLastCalledWith({
      beforeId: 61,
      offset: 20,
      project: '',
    });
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
