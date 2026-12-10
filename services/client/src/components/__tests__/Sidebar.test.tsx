import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
  act,
} from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router';
import userEvent from '@testing-library/user-event';
import { Sidebar } from '../Sidebar';
import { ProposalCountsProvider } from '../../context/ProposalCountsContext';
import { PageRefreshProvider } from '../../context/PageRefreshContext';
import { usePageRefresh } from '../../context/usePageRefresh';

declare const jsdom: { window: { localStorage: Storage } };

const mockNotify = vi.fn();

vi.mock('../../api', () => ({
  api: {
    harness: {
      sync: vi.fn(),
      unsync: vi.fn(),
    },
    actionItemProposals: { counts: vi.fn() },
    proposals: { counts: vi.fn() },
  },
}));

vi.mock('../../context/useNotification', () => ({
  useNotification: () => ({ notify: mockNotify }),
}));

import { api } from '../../api';

function CountedSidebar() {
  return (
    <ProposalCountsProvider>
      <Sidebar />
    </ProposalCountsProvider>
  );
}

function renderSidebar(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <CountedSidebar />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.actionItemProposals.counts).mockReset().mockResolvedValue({
    pending: 0,
    approved: 22,
    rejected: 89,
    superseded: 5,
  });
  vi.mocked(api.proposals.counts)
    .mockReset()
    .mockResolvedValue({ pending: 0, approved: 12, rejected: 81 });
  // Node's experimental global storage must not shadow the jsdom browser store.
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
  window.localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Sidebar', () => {
  it('shows independent pending totals while keeping navigation names unchanged', async () => {
    vi.mocked(api.actionItemProposals.counts).mockResolvedValue({
      pending: 3,
      approved: 22,
      rejected: 89,
      superseded: 5,
    });
    vi.mocked(api.proposals.counts).mockResolvedValue({
      pending: 7,
      approved: 12,
      rejected: 81,
    });
    renderSidebar('/action-items/proposals');
    const actionLink = screen.getByRole('link', {
      name: 'Proposed action items',
    });
    const harnessLink = screen.getByRole('link', {
      name: 'Proposals',
    });
    await waitFor(() =>
      expect(actionLink).toHaveAccessibleDescription('3 pending proposals'),
    );
    expect(within(actionLink).getByText('3')).toHaveClass(
      'sidebar-proposal-count',
    );
    expect(harnessLink).toHaveAccessibleDescription('7 pending proposals');
    expect(within(harnessLink).getByText('7')).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    await fireEvent.click(harnessLink);
    expect(within(actionLink).getByText('3')).toBeInTheDocument();
    expect(within(harnessLink).getByText('7')).toBeInTheDocument();
  });

  it('hides confirmed zero totals even when resolved proposals exist', async () => {
    renderSidebar();
    await waitFor(() =>
      expect(
        screen.getByRole('link', { name: 'Proposals' }),
      ).toHaveAccessibleDescription('0 pending proposals'),
    );
    expect(document.querySelectorAll('.sidebar-proposal-count')).toHaveLength(
      0,
    );
  });

  it('refreshes after shared invalidation and preserves the last count on failed reads', async () => {
    function Refresh() {
      const { refreshPage } = usePageRefresh();
      return <button onClick={refreshPage}>Refresh counts</button>;
    }
    vi.mocked(api.proposals.counts)
      .mockResolvedValueOnce({ pending: 4, approved: 0, rejected: 0 })
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue({ pending: 0, approved: 4, rejected: 0 });
    render(
      <MemoryRouter>
        <PageRefreshProvider>
          <CountedSidebar />
          <Refresh />
        </PageRefreshProvider>
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: 'Proposals' });
    await waitFor(() =>
      expect(link).toHaveAccessibleDescription('4 pending proposals'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh counts' }));
    await waitFor(() =>
      expect(link).toHaveAccessibleDescription(
        '4 pending proposals; count may be out of date',
      ),
    );
    expect(within(link).getByText('4')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh counts' }));
    await waitFor(() =>
      expect(link).toHaveAccessibleDescription('0 pending proposals'),
    );
    expect(link.querySelector('.sidebar-proposal-count')).toBeNull();
  });

  it.each([-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, undefined])(
    'does not invent a zero badge from an invalid count (%s)',
    async (pending) => {
      vi.mocked(api.proposals.counts).mockResolvedValue({
        pending,
        approved: 0,
        rejected: 0,
      } as Awaited<ReturnType<typeof api.proposals.counts>>);
      renderSidebar();
      await waitFor(() =>
        expect(
          screen.getByRole('link', { name: 'Proposals' }),
        ).toHaveAccessibleDescription('Pending proposal count unavailable'),
      );
      expect(document.querySelectorAll('.sidebar-proposal-count')).toHaveLength(
        0,
      );
    },
  );

  it('polls for new proposals and pauses reads while hidden', async () => {
    vi.useFakeTimers();
    try {
      renderSidebar();
      await act(async () => {});
      vi.mocked(api.proposals.counts).mockResolvedValue({
        pending: 2,
        approved: 0,
        rejected: 0,
      });
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(
        screen.getByRole('link', { name: 'Proposals' }),
      ).toHaveAccessibleDescription('2 pending proposals');
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      fireEvent(document, new Event('visibilitychange'));
      const calls = vi.mocked(api.proposals.counts).mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(45_000));
      expect(api.proposals.counts).toHaveBeenCalledTimes(calls);
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => {});
      expect(api.proposals.counts).toHaveBeenCalledTimes(calls + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders title', () => {
    renderSidebar();
    expect(screen.getByText('Agent Smith')).toBeInTheDocument();
  });

  it('renders all navigation links', () => {
    renderSidebar();
    for (const label of [
      'Action items',
      'Agents',
      'Hooks',
      'Rules',
      'Skills',
      'Tools',
      'Audit',
      'Evals',
      'Jobs',
      'Proposals',
      'Results',
      'Chat',
      'News Feed',
      'Meetings',
      'Memory',
      'Plans',
      'Profiles',
      'Projects',
      'Proposed action items',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it('keeps Profiles active while a profile is open', () => {
    renderSidebar('/profiles/profile-id');
    const link = screen.getByRole('link', { name: 'Profiles' });
    expect(link).toHaveAttribute('href', '/profiles');
    expect(link).toHaveClass('active');
    expect(screen.getByRole('link', { name: 'Meetings' })).not.toHaveClass(
      'active',
    );
  });

  it('orders named groups by workspace, harness and operations, retaining all 20 alphabetized links', () => {
    renderSidebar();
    expect(
      screen
        .getAllByRole('heading', { level: 2 })
        .map((heading) => heading.textContent?.replace('›', '')),
    ).toEqual(['Workspace', 'Harness', 'Operations']);
    const sections = screen.getAllByRole('region').map((section) =>
      within(section)
        .queryAllByRole('link')
        .map((link) => link.querySelector('.sidebar-link-label')?.textContent),
    );
    expect(sections).toEqual([
      [
        'Action items',
        'Chat',
        'Costs',
        'Meetings',
        'News Feed',
        'Plans',
        'Profiles',
        'Projects',
        'Proposed action items',
      ],
      ['Agents', 'Hooks', 'Memory', 'Rules', 'Skills', 'Tools'],
      ['Audit', 'Evals', 'Jobs', 'Proposals', 'Results'],
    ]);
    expect(screen.getAllByRole('link')).toHaveLength(20);
  });

  it('supports mouse, Enter and Space disclosure while removing collapsed links from keyboard navigation', async () => {
    const user = userEvent.setup();
    renderSidebar();
    const toggle = screen.getByRole('button', { name: 'Harness' });
    const panel = document.getElementById(
      toggle.getAttribute('aria-controls')!,
    );
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(panel).toHaveAttribute('hidden');
    expect(
      screen.queryByRole('link', { name: 'Rules' }),
    ).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('link', { name: 'Rules' })).toBeVisible();
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Operations' })).toHaveFocus();
  });

  it('restores collapsed groups across remounts while opening the current route group', () => {
    const first = renderSidebar('/action-items');
    fireEvent.click(screen.getByRole('button', { name: 'Operations' }));
    expect(
      JSON.parse(window.localStorage.getItem('agent-smith.sidebar.v1')!),
    ).toEqual({ version: 1, collapsed: ['maintenance'] });
    first.unmount();
    renderSidebar('/profiles/profile-id');
    expect(screen.getByRole('button', { name: 'Operations' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.getByRole('button', { name: 'Workspace' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByRole('link', { name: 'Profiles' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it.each([
    ['/harness/rule/83', 'Rules'],
    ['/memory', 'Memory'],
  ])(
    'opens initially collapsed destination %s without forcing other groups open',
    (path, label) => {
      window.localStorage.setItem(
        'agent-smith.sidebar.v1',
        JSON.stringify({
          version: 1,
          collapsed: ['external', 'harness', 'maintenance'],
        }),
      );
      renderSidebar(path);
      expect(screen.getByRole('button', { name: 'Harness' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      expect(screen.getByRole('button', { name: 'Workspace' })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      expect(
        screen.getByRole('button', { name: 'Operations' }),
      ).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByRole('link', { name: label })).toHaveClass('active');
      expect(screen.getByRole('link', { name: label })).toHaveAttribute(
        'aria-current',
        'page',
      );
      expect(
        JSON.parse(window.localStorage.getItem('agent-smith.sidebar.v1')!),
      ).toEqual({ version: 1, collapsed: ['external', 'maintenance'] });
    },
  );

  it('opens route destinations and allows the active group to be collapsed manually afterwards', () => {
    function RouteControls() {
      const navigate = useNavigate();
      return (
        <>
          <button onClick={() => navigate('/harness/rule/83')}>
            Open rule
          </button>
          <button onClick={() => navigate('/harness/hook/new')}>
            New hook
          </button>
          <button onClick={() => navigate('/memory')}>Open memory</button>
          <button onClick={() => navigate('/jobs/1')}>Open job</button>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={['/profiles/profile-id']}>
        <CountedSidebar />
        <RouteControls />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    fireEvent.click(screen.getByRole('button', { name: 'Operations' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open rule' }));
    expect(screen.getByRole('link', { name: 'Rules' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    expect(
      screen.queryByRole('link', { name: 'Rules' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New hook' }));
    expect(screen.getByRole('link', { name: 'Hooks' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open memory' }));
    expect(screen.getByRole('link', { name: 'Memory' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open job' }));
    expect(screen.getByRole('link', { name: 'Jobs' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it.each([
    'not-json',
    '{"version":2,"collapsed":["harness"]}',
    '{"version":1,"collapsed":"harness"}',
    '{"version":1,"collapsed":["unknown"]}',
  ])('ignores malformed or incompatible stored preferences: %s', (stored) => {
    window.localStorage.setItem('agent-smith.sidebar.v1', stored);
    renderSidebar();
    for (const name of ['Workspace', 'Harness', 'Operations']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
    }
  });

  it('keeps disclosure usable when browser storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage denied', 'SecurityError');
    });
    renderSidebar();
    const toggle = screen.getByRole('button', { name: 'Workspace' });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByRole('link', { name: 'Action items' })).toBeVisible();
  });

  it('keeps deployment actions outside the scrolling navigation region', () => {
    const { container } = renderSidebar();
    const scrolling = container.querySelector('.sidebar-navigation');
    const footer = container.querySelector('.sidebar-footer');
    expect(scrolling?.contains(footer)).toBe(false);
    expect(footer?.contains(screen.getByRole('button', { name: 'Sync' }))).toBe(
      true,
    );
    expect(
      footer?.contains(screen.getByRole('button', { name: 'Unsync' })),
    ).toBe(true);
  });

  it.each(['sync', 'unsync'] as const)(
    'locks both deployment actions while %s waits without locking navigation',
    async (action) => {
      let finish!: (result: {
        success: boolean;
        stdout: string;
        stderr: string;
        removed: string[];
      }) => void;
      const response = new Promise<{
        success: boolean;
        stdout: string;
        stderr: string;
        removed: string[];
      }>((resolve) => {
        finish = resolve;
      });
      vi.mocked(api.harness[action]).mockReturnValueOnce(response);
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderSidebar();
      fireEvent.click(
        screen.getByRole('button', {
          name: action === 'sync' ? 'Sync' : 'Unsync',
        }),
      );
      expect(
        screen.getByRole('button', { name: /^(Sync|Syncing\.\.\.)$/ }),
      ).toBeDisabled();
      expect(
        screen.getByRole('button', { name: /^(Unsync|Unsyncing\.\.\.)$/ }),
      ).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Workspace' })).toBeEnabled();
      fireEvent.click(
        screen.getByRole('button', {
          name: action === 'sync' ? 'Unsync' : 'Sync',
        }),
      );
      expect(
        api.harness[action === 'sync' ? 'unsync' : 'sync'],
      ).not.toHaveBeenCalled();
      finish({ success: true, stdout: '', stderr: '', removed: [] });
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Sync' })).toBeEnabled(),
      );
      expect(screen.getByRole('button', { name: 'Unsync' })).toBeEnabled();
    },
  );

  it('sync success notifies user', async () => {
    vi.mocked(api.harness.sync).mockResolvedValue({
      success: true,
      stdout: '',
      stderr: '',
    });
    renderSidebar();
    fireEvent.click(screen.getByText('Sync'));
    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith('Sync complete', 'success'),
    );
  });

  it('sync failure notifies with error', async () => {
    vi.mocked(api.harness.sync).mockResolvedValue({
      success: false,
      stdout: '',
      stderr: 'boom',
    });
    renderSidebar();
    fireEvent.click(screen.getByText('Sync'));
    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith('Sync failed: boom', 'error'),
    );
  });

  it('sync exception notifies with error', async () => {
    vi.mocked(api.harness.sync).mockRejectedValue(new Error('network'));
    renderSidebar();
    fireEvent.click(screen.getByText('Sync'));
    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith('Sync error: network', 'error'),
    );
  });

  it('unsync requires confirmation', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderSidebar();
    fireEvent.click(screen.getByText('Unsync'));
    expect(api.harness.unsync).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('unsync success notifies with count', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.harness.unsync).mockResolvedValue({
      success: true,
      removed: ['/a', '/b'],
    });
    renderSidebar();
    fireEvent.click(screen.getByText('Unsync'));
    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith(
        'Unsynced — 2 items removed',
        'success',
      ),
    );
    vi.restoreAllMocks();
  });
});
