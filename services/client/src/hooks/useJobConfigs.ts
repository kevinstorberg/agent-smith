import { useEffect, useRef, useState } from 'react';
import { api, type Job, type JobConfig } from '../api';
import { formatError } from '../constants';
import { useNotification } from '../context/useNotification';
import { useApiMutation } from './useApiMutation';

type Values = Pick<JobConfig, 'device' | 'repo' | 'enabled' | 'exclude'>;
type Action =
  | { type: 'save'; values: Values; original: JobConfig | null }
  | { type: 'toggle'; config: JobConfig }
  | { type: 'remove'; config: JobConfig };

export function useJobConfigs({
  job,
  onChanged,
  onBusyChange,
}: {
  job: Job | null;
  onChanged: (update: (current: JobConfig[]) => JobConfig[]) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const { notify } = useNotification();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [editing, setEditing] = useState(false);
  const [original, setOriginal] = useState<JobConfig | null>(null);
  const [values, setValues] = useState<Values>({
    device: '',
    repo: '*',
    enabled: true,
    exclude: false,
  });
  const mutation = useApiMutation({
    mutationFn: async (action: Action) => {
      if (!job)
        throw new Error('Reload the job before changing device permissions.');
      onBusyChange(true);
      try {
        if (action.type === 'remove') {
          await api.jobs.configs.remove(job.id, action.config.id);
          return (current: JobConfig[]) =>
            current.filter((config) => config.id !== action.config.id);
        }
        let configs: JobConfig[];
        if (action.type === 'toggle') {
          configs = await api.jobs.configs.update(job.id, action.config.id, {
            enabled: !action.config.enabled,
          });
        } else if (action.original) {
          const changed = Object.fromEntries(
            Object.entries(action.values).filter(
              ([key, value]) =>
                value !== action.original?.[key as keyof Values],
            ),
          );
          configs = await api.jobs.configs.update(
            job.id,
            action.original.id,
            changed,
          );
        } else {
          configs = await api.jobs.configs.add(job.id, action.values);
        }
        return () => configs;
      } finally {
        if (mounted.current) onBusyChange(false);
      }
    },
    onSuccess: (update) => {
      if (!mounted.current) return;
      onChanged(update);
      setEditing(false);
      notify('Device permissions saved', 'success');
    },
    onError: (error) => {
      if (mounted.current) notify(formatError(error), 'error');
    },
  });

  return {
    editing,
    values,
    setValue: <K extends keyof Values>(key: K, value: Values[K]) =>
      setValues((current) => ({ ...current, [key]: value })),
    saving: mutation.loading,
    add: () => {
      setOriginal(null);
      setValues({
        device: job?.device_name ?? '',
        repo: '*',
        enabled: true,
        exclude: false,
      });
      setEditing(true);
    },
    edit: (config: JobConfig) => {
      setOriginal(config);
      setValues({
        device: config.device,
        repo: config.repo,
        enabled: config.enabled,
        exclude: config.exclude,
      });
      setEditing(true);
    },
    cancel: () => setEditing(false),
    save: () => mutation.mutate({ type: 'save', values, original }),
    toggle: (config: JobConfig) => mutation.mutate({ type: 'toggle', config }),
    remove: (config: JobConfig) => mutation.mutate({ type: 'remove', config }),
  };
}
