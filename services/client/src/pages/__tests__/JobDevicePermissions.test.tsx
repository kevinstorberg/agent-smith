import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Link, Route, Routes } from 'react-router';
import { api, type Job } from '../../api';
import { POLL_INTERVAL_MS } from '../../constants';
import { NotificationBar } from '../../components/NotificationBar';
import { renderWithProviders } from '../../test-utils';
import { JobDetailPage } from '../JobDetailPage';
import { jobFixture } from './jobFixture';

vi.mock('../../api', () => ({
  api: {
    jobs: {
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      setScheduling: vi.fn(),
      runNow: vi.fn(),
      executions: vi.fn(),
      execution: vi.fn(),
      configs: { add: vi.fn(), update: vi.fn(), remove: vi.fn() },
    },
  },
}));

let job: Job;
beforeEach(() => {
  vi.resetAllMocks();
  job = {
    ...jobFixture,
    device_name: 'laptop',
    runs_on_device: true,
    configs: [
      { ...jobFixture.configs![0], device: 'laptop', repo: '/work/project' },
      { ...jobFixture.configs![0], id: 2, device: 'desktop', exclude: true },
    ],
  };
  vi.mocked(api.jobs.get).mockResolvedValue(job);
  vi.mocked(api.jobs.executions).mockResolvedValue({ items: [], total: 0 });
  vi.mocked(api.jobs.create).mockResolvedValue(job);
});
afterEach(() => vi.useRealTimers());

function open(path = '/jobs/42') {
  return renderWithProviders(
    <>
      <NotificationBar />
      <Link to="/jobs/43">Other job</Link>
      <Routes>
        <Route path="/jobs/:id" element={<JobDetailPage />} />
      </Routes>
    </>,
    { initialEntries: [path] },
  );
}
const form = () =>
  within(screen.getByRole('group', { name: 'Device permission' }));
const table = () =>
  within(screen.getByRole('table', { name: 'Job configurations' }));

it('creates a job with an array of arbitrary device names', async () => {
  open('/jobs/new');
  fireEvent.change(screen.getByLabelText('Job name'), {
    target: { value: 'Chosen devices' },
  });
  fireEvent.change(screen.getByLabelText('Command'), {
    target: { value: 'echo harmless' },
  });
  fireEvent.change(screen.getByLabelText('Run on'), {
    target: { value: 'selected_devices' },
  });
  fireEvent.change(screen.getByLabelText('Allowed devices'), {
    target: { value: 'future-laptop\nunknown-desktop' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        device_scope: 'selected_devices',
        allowed_devices: ['future-laptop', 'unknown-desktop'],
      }),
    ),
  );
});

it('sends All devices explicitly instead of relying on the server default', async () => {
  open('/jobs/new');
  fireEvent.change(screen.getByLabelText('Job name'), {
    target: { value: 'Every device' },
  });
  fireEvent.change(screen.getByLabelText('Command'), {
    target: { value: 'echo harmless' },
  });
  fireEvent.change(screen.getByLabelText('Run on'), {
    target: { value: 'all_devices' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({ device_scope: 'all_devices' }),
    ),
  );
  expect(vi.mocked(api.jobs.create).mock.calls[0][0]).not.toHaveProperty(
    'allowed_devices',
  );
});

it('edits an exact device name without rewriting unchanged repository or exclusion settings', async () => {
  open();
  await screen.findByText('Automatic runs are allowed on this device.', {
    exact: false,
  });
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Edit permission for laptop in /work/project',
    }),
  );
  expect(form().getByLabelText('Repository')).toHaveValue('/work/project');
  expect(
    form().queryByRole('group', { name: 'Agents' }),
  ).not.toBeInTheDocument();
  fireEvent.change(form().getByLabelText('Device'), {
    target: { value: 'new-studio' },
  });
  const configs = [
    { ...job.configs![0], device: 'new-studio' },
    job.configs![1],
  ];
  vi.mocked(api.jobs.configs.update).mockResolvedValue(configs);
  vi.mocked(api.jobs.get).mockResolvedValue({
    ...job,
    configs,
    runs_on_device: false,
  });
  fireEvent.click(form().getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.jobs.configs.update).toHaveBeenCalledWith(42, 1, {
      device: 'new-studio',
    }),
  );
  await screen.findByText('Automatic runs are disabled on this device.', {
    exact: false,
  });
  expect(table().getByRole('cell', { name: 'new-studio' })).toBeInTheDocument();
  expect(job.configs![0].device).toBe('laptop');
});

it('makes an existing All devices rule explicit and lets it become one named permission', async () => {
  job = { ...jobFixture, device_name: 'laptop', runs_on_device: true };
  vi.mocked(api.jobs.get).mockResolvedValue(job);
  open();
  await screen.findByText(
    'All devices is enabled. Edit or disable that rule before adding a restricted device list.',
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Edit permission for * in *' }),
  );
  fireEvent.change(form().getByLabelText('Device'), {
    target: { value: 'laptop' },
  });
  const configs = [{ ...job.configs![0], device: 'laptop' }];
  vi.mocked(api.jobs.configs.update).mockResolvedValue(configs);
  vi.mocked(api.jobs.get).mockResolvedValue({ ...job, configs });
  fireEvent.click(form().getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.jobs.configs.update).toHaveBeenCalledWith(42, 1, {
      device: 'laptop',
    }),
  );
  await waitFor(() =>
    expect(
      table().queryByRole('cell', { name: 'All devices' }),
    ).not.toBeInTheDocument(),
  );
});

it('disables and enables one permission while preserving the job schedule and other rules', async () => {
  open();
  await screen.findByRole('button', {
    name: 'Disable permission for laptop in /work/project',
  });
  const disabled = [{ ...job.configs![0], enabled: false }, job.configs![1]];
  vi.mocked(api.jobs.configs.update)
    .mockResolvedValueOnce(disabled)
    .mockResolvedValueOnce(job.configs!);
  vi.mocked(api.jobs.get)
    .mockResolvedValueOnce({ ...job, configs: disabled, runs_on_device: false })
    .mockResolvedValue(job);
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Disable permission for laptop in /work/project',
    }),
  );
  await screen.findByText('Automatic runs are disabled on this device.', {
    exact: false,
  });
  expect(api.jobs.configs.update).toHaveBeenLastCalledWith(42, 1, {
    enabled: false,
  });
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Enable permission for laptop in /work/project',
    }),
  );
  await screen.findByText('Automatic runs are allowed on this device.', {
    exact: false,
  });
  expect(api.jobs.configs.update).toHaveBeenLastCalledWith(42, 1, {
    enabled: true,
  });
  expect(api.jobs.setScheduling).not.toHaveBeenCalled();
  expect(api.jobs.runNow).not.toHaveBeenCalled();
  expect(job.configs![1].exclude).toBe(true);
});

it('adds an arbitrary device and removes only its permission, without deleting the job', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Add device' }));
  expect(form().getByLabelText('Device')).toHaveValue('laptop');
  fireEvent.change(form().getByLabelText('Device'), {
    target: { value: 'future-computer' },
  });
  const added = {
    ...job.configs![0],
    id: 3,
    device: 'future-computer',
    repo: '*',
  };
  const configs = [...job.configs!, added];
  vi.mocked(api.jobs.configs.add).mockResolvedValue(configs);
  vi.mocked(api.jobs.get).mockResolvedValue({ ...job, configs });
  fireEvent.click(form().getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.jobs.configs.add).toHaveBeenCalledWith(42, {
      device: 'future-computer',
      repo: '*',
      enabled: true,
      exclude: false,
    }),
  );
  vi.mocked(api.jobs.configs.remove).mockResolvedValue(undefined);
  vi.mocked(api.jobs.get).mockResolvedValue(job);
  fireEvent.click(
    await screen.findByRole('button', {
      name: 'Remove permission for future-computer in *',
    }),
  );
  await waitFor(() =>
    expect(api.jobs.configs.remove).toHaveBeenCalledWith(42, 3),
  );
  await waitFor(() =>
    expect(
      table().queryByRole('cell', { name: 'future-computer' }),
    ).not.toBeInTheDocument(),
  );
  expect(api.jobs.remove).not.toHaveBeenCalled();
});

it('retains a failed save draft and does not report success', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Add device' }));
  fireEvent.change(form().getByLabelText('Device'), {
    target: { value: 'my-new-device' },
  });
  vi.mocked(api.jobs.configs.add).mockRejectedValue(
    new Error('Device save unavailable'),
  );
  fireEvent.click(form().getByRole('button', { name: 'Save' }));
  await screen.findByText('Device save unavailable');
  expect(form().getByLabelText('Device')).toHaveValue('my-new-device');
  expect(
    screen.queryByText('Device permissions saved'),
  ).not.toBeInTheDocument();
  expect(api.jobs.configs.add).toHaveBeenCalledTimes(1);
});

it('keeps drafts during polling and rejects an older GET after a successful permission change', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  open();
  await screen.findByRole('button', { name: 'Add device' });
  let resolveOld!: (value: Job) => void;
  vi.mocked(api.jobs.get).mockReturnValueOnce(
    new Promise((resolve) => {
      resolveOld = resolve;
    }),
  );
  await act(async () => {
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
  });
  await waitFor(() => expect(api.jobs.get).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: 'Add device' }));
  fireEvent.change(form().getByLabelText('Device'), {
    target: { value: 'future-studio' },
  });
  await act(async () => {
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
  });
  expect(form().getByLabelText('Device')).toHaveValue('future-studio');
  const configs = [
    ...job.configs!,
    { ...job.configs![0], id: 3, device: 'future-studio' },
  ];
  vi.mocked(api.jobs.configs.add).mockResolvedValue(configs);
  vi.mocked(api.jobs.get).mockResolvedValue({
    ...job,
    configs,
    runs_on_device: false,
  });
  fireEvent.click(form().getByRole('button', { name: 'Save' }));
  await screen.findByText('Automatic runs are disabled on this device.', {
    exact: false,
  });
  await act(async () => {
    resolveOld(job);
  });
  expect(
    screen.getByText('Automatic runs are disabled on this device.', {
      exact: false,
    }),
  ).toBeInTheDocument();
  expect(
    table().getByRole('cell', { name: 'future-studio' }),
  ).toBeInTheDocument();
});

it('does not repeat a successful write when the following refresh fails', async () => {
  open();
  const button = await screen.findByRole('button', {
    name: 'Disable permission for laptop in /work/project',
  });
  const configs = [{ ...job.configs![0], enabled: false }, job.configs![1]];
  vi.mocked(api.jobs.configs.update).mockResolvedValue(configs);
  vi.mocked(api.jobs.get).mockRejectedValue(new Error('Read unavailable'));
  fireEvent.click(button);
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(
    screen.getByRole('button', {
      name: 'Enable permission for laptop in /work/project',
    }),
  ).toBeInTheDocument();
  vi.mocked(api.jobs.get).mockResolvedValue({
    ...job,
    configs,
    runs_on_device: false,
  });
  fireEvent.click(retry);
  await screen.findByText('Automatic runs are disabled on this device.', {
    exact: false,
  });
  expect(api.jobs.configs.update).toHaveBeenCalledTimes(1);
});

it('does not apply an old mutation acknowledgment after navigating to another job', async () => {
  open();
  await screen.findByRole('button', {
    name: 'Disable permission for laptop in /work/project',
  });
  let resolveWrite!: (configs: NonNullable<Job['configs']>) => void;
  vi.mocked(api.jobs.configs.update).mockReturnValue(
    new Promise((resolve) => {
      resolveWrite = resolve;
    }),
  );
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Disable permission for laptop in /work/project',
    }),
  );
  vi.mocked(api.jobs.get).mockResolvedValue({
    ...job,
    id: 43,
    name: 'Other schedule',
  });
  fireEvent.click(screen.getByRole('link', { name: 'Other job' }));
  await screen.findByRole('heading', { name: 'Other schedule' });
  await act(async () => {
    resolveWrite([{ ...job.configs![0], enabled: false }]);
  });
  expect(
    screen.getByText('Automatic runs are allowed on this device.', {
      exact: false,
    }),
  ).toBeInTheDocument();
  expect(
    screen.queryByText('Device permissions saved'),
  ).not.toBeInTheDocument();
});
