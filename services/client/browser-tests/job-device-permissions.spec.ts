import { test, expect, type APIRequest } from './fixtures';
import { jobFixture } from '../src/pages/__tests__/jobFixture';
import type { Job } from '../src/api';
import {
  expectControlReachable,
  expectDocumentContained,
  expectMainContained,
} from './geometry';

function deviceJob(devices = ['studio', 'desktop']): Job {
  return {
    ...jobFixture,
    device_name: devices[0],
    runs_on_device: true,
    configs: devices.map((device, index) => ({
      ...jobFixture.configs![0],
      id: index + 1,
      device,
    })),
  };
}

test('creates a named-device array and changes automatic permission through the real UI', async ({
  page,
  fixtureAPI,
}, testInfo) => {
  let job = deviceJob(['unknown-studio', 'unknown-travel']);
  fixtureAPI.mock(
    'POST',
    '/api/jobs',
    ({ request }: APIRequest) => {
      expect(request.postDataJSON()).toMatchObject({
        device_scope: 'selected_devices',
        allowed_devices: ['unknown-studio', 'unknown-travel'],
      });
      return job;
    },
    201,
  );
  fixtureAPI.get('/api/jobs/42', () => job);
  fixtureAPI.get('/api/jobs/42/executions', { items: [], total: 0 });
  fixtureAPI.mock(
    'PATCH',
    '/api/jobs/42/configs/1',
    ({ request }: APIRequest) => {
      expect(request.postDataJSON()).toEqual({ device: 'another-computer' });
      job = {
        ...job,
        configs: [
          { ...job.configs![0], device: 'another-computer' },
          job.configs![1],
        ],
        runs_on_device: false,
      };
      return job.configs;
    },
  );
  await page.goto('/jobs/new');
  await expect(page.getByLabel('Run on')).toHaveValue('this_device');
  await page.getByLabel('Job name').fill('Selected computers');
  await page.getByLabel('Command', { exact: true }).fill('echo harmless');
  await page.getByLabel('Run on').selectOption('selected_devices');
  await page
    .getByLabel('Allowed devices')
    .fill('unknown-studio\nunknown-travel');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: job.name })).toBeVisible();
  const table = page.getByRole('table', { name: 'Job configurations' });
  await expect(
    table.getByRole('cell', { name: 'unknown-studio', exact: true }),
  ).toBeVisible();
  await expect(
    table.getByRole('cell', { name: 'unknown-travel', exact: true }),
  ).toBeVisible();
  const edit = page.getByRole('button', {
    name: 'Edit permission for unknown-studio in *',
  });
  await expectControlReachable(edit);
  await edit.click();
  const form = page.getByRole('group', {
    name: 'Device permission',
    exact: true,
  });
  await expect(
    form.getByRole('group', { name: 'Agents', exact: true }),
  ).toHaveCount(0);
  await form.getByLabel('Device', { exact: true }).fill('another-computer');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(
    page.getByText('Automatic runs are disabled on this device.', {
      exact: false,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(
    table.getByRole('cell', { name: 'another-computer', exact: true }),
  ).toBeVisible();
  await expectDocumentContained(page);
  await expectMainContained(page);
  if (testInfo.project.name.endsWith('1440')) {
    const path = testInfo.outputPath('device-permissions.png');
    await page.screenshot({ path });
    await testInfo.attach('device-permissions', {
      path,
      contentType: 'image/png',
    });
  }
});

test('enables, disables, adds and removes permissions without running or deleting the job', async ({
  page,
  fixtureAPI,
}) => {
  let job = deviceJob();
  job.configs![0].repo = 'project-name';
  fixtureAPI.get('/api/jobs/42', () => job);
  fixtureAPI.get('/api/jobs/42/executions', { items: [], total: 0 });
  fixtureAPI.mock(
    'PATCH',
    '/api/jobs/42/configs/1',
    ({ request }: APIRequest) => {
      const body = request.postDataJSON();
      expect(Object.keys(body)).toEqual(['enabled']);
      job = {
        ...job,
        configs: [
          { ...job.configs![0], enabled: body.enabled },
          job.configs![1],
        ],
        runs_on_device: body.enabled,
      };
      return job.configs;
    },
  );
  fixtureAPI.mock(
    'POST',
    '/api/jobs/42/configs',
    ({ request }: APIRequest) => {
      expect(request.postDataJSON()).toEqual({
        device: 'future-computer',
        repo: '*',
        enabled: true,
        exclude: false,
      });
      job = {
        ...job,
        configs: [
          ...job.configs!,
          { ...job.configs![0], id: 3, repo: '*', device: 'future-computer' },
        ],
      };
      return job.configs;
    },
    201,
  );
  fixtureAPI.mock('DELETE', '/api/jobs/42/configs/3', () => {
    job = { ...job, configs: job.configs!.filter((config) => config.id !== 3) };
    return { deleted: true, id: 3 };
  });
  await page.goto('/jobs/42');
  const disable = page.getByRole('button', {
    name: 'Disable permission for studio in project-name',
  });
  await expectControlReachable(disable);
  await disable.click();
  await expect(
    page.getByText('Automatic runs are disabled on this device.', {
      exact: false,
    }),
  ).toBeVisible();
  await page
    .getByRole('button', {
      name: 'Enable permission for studio in project-name',
    })
    .click();
  await expect(
    page.getByText('Automatic runs are allowed on this device.', {
      exact: false,
    }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Add device', exact: true }).click();
  const form = page.getByRole('group', {
    name: 'Device permission',
    exact: true,
  });
  await form.getByLabel('Device', { exact: true }).fill('future-computer');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  const remove = page.getByRole('button', {
    name: 'Remove permission for future-computer in *',
  });
  await expectControlReachable(remove);
  await remove.click();
  await expect(
    page.getByRole('cell', { name: 'future-computer', exact: true }),
  ).toHaveCount(0);
  expect(job.configs!.map((config) => config.device)).toEqual([
    'studio',
    'desktop',
  ]);
  expect(job.configs![0].repo).toBe('project-name');
  expect(
    fixtureAPI.requests
      .filter((request) => request.method !== 'GET')
      .map((request) => request.method),
  ).toEqual(['PATCH', 'PATCH', 'POST', 'DELETE']);
  await expectDocumentContained(page);
  await expectMainContained(page);
});

test('retains a failed device edit and contains long device identities on small screens', async ({
  page,
  fixtureAPI,
}) => {
  let job = deviceJob(['device-' + 'x'.repeat(90), 'desktop']);
  job.configs![0].repo = 'project-name';
  fixtureAPI.get('/api/jobs/42', () => job);
  fixtureAPI.get('/api/jobs/42/executions', { items: [], total: 0 });
  fixtureAPI.mock(
    'PATCH',
    '/api/jobs/42/configs/1',
    { detail: 'Device permission save unavailable' },
    503,
  );
  await page.goto('/jobs/42');
  await expectMainContained(page);
  const edit = page.getByRole('button', {
    name: `Edit permission for ${job.device_name} in project-name`,
  });
  await expectControlReachable(edit);
  await edit.click();
  const form = page.getByRole('group', {
    name: 'Device permission',
    exact: true,
  });
  await form.getByLabel('Device', { exact: true }).fill('future-studio');
  const save = form.getByRole('button', { name: 'Save', exact: true });
  await expectControlReachable(save);
  await save.click();
  await expect(page.getByRole('alert')).toContainText(
    'Device permission save unavailable',
  );
  await expect(form.getByLabel('Device', { exact: true })).toHaveValue(
    'future-studio',
  );
  await expect(form.getByLabel('Repository')).toHaveValue('project-name');
  await expect(
    page.getByText('Device permissions saved', { exact: true }),
  ).toHaveCount(0);
  fixtureAPI.mock(
    'PATCH',
    '/api/jobs/42/configs/1',
    ({ request }: APIRequest) => {
      expect(request.postDataJSON()).toEqual({ device: 'future-studio' });
      job = {
        ...job,
        configs: [
          { ...job.configs![0], device: 'future-studio' },
          job.configs![1],
        ],
        runs_on_device: false,
      };
      return job.configs;
    },
  );
  await save.click();
  await expect(
    page.getByText('Automatic runs are disabled on this device.', {
      exact: false,
    }),
  ).toBeVisible();
  await expectMainContained(page);
  await expectDocumentContained(page);
});
