import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api';
import { useApiRead } from '../hooks/useApiRead';
import { usePolling } from '../hooks/usePolling';
import { useNotification } from '../context/useNotification';
import { DateCell } from './table';

const START_TIMEOUT_MS = 60_000;
const GENERATION_POLL_MS = 5_000;
const TERMINAL = new Set(['success', 'failed', 'timeout', 'interrupted']);

export function HarnessProposalGeneration({
  onCompleted,
}: {
  onCompleted: () => void;
}) {
  const read = useApiRead(api.proposals.generation);
  const status = read.data;
  const [starting, setStarting] = useState<{ baseline: number | null } | null>(
    null,
  );
  const [startError, setStartError] = useState<string | null>(null);
  const observed = useRef<{ id: number | null; status: string } | null>(null);
  const mounted = useRef(false);
  const { notify } = useNotification();
  usePolling(() => read.refresh({ showLoading: false }), {
    intervalMs:
      starting || status?.status === 'running' ? GENERATION_POLL_MS : undefined,
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!starting) return;
    const timer = window.setTimeout(() => {
      setStarting(null);
      setStartError(
        'Generation did not start within one minute; check the worker in Jobs before retrying.',
      );
    }, START_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [starting]);

  useEffect(() => {
    if (!status) return;
    const previous = observed.current;
    observed.current = { id: status.execution_id, status: status.status };
    const newExecution =
      status.execution_id !== null &&
      starting !== null &&
      status.execution_id !== starting.baseline;
    if (newExecution) setStarting(null);
    if (
      status.execution_id !== null &&
      TERMINAL.has(status.status) &&
      (newExecution ||
        (previous &&
          (previous.id !== status.execution_id ||
            previous.status === 'running')))
    ) {
      onCompleted();
    }
  }, [status, starting, onCompleted]);

  async function generate() {
    if (!status || starting || status.status === 'running') return;
    setStartError(null);
    setStarting({ baseline: status.execution_id });
    try {
      await api.proposals.generate();
      if (!mounted.current) return;
      notify('Generation started.', 'success');
      void read.refresh({ showLoading: false });
    } catch (error) {
      if (!mounted.current) return;
      setStarting(null);
      const message = `Generate failed: ${error instanceof Error ? error.message : String(error)}`;
      setStartError(message);
      notify(message, 'error');
    }
  }

  return (
    <>
      <div className="page-header">
        <h2 className="page-title">Proposals</h2>
        <button
          className="btn btn-primary"
          onClick={generate}
          disabled={
            !status ||
            Boolean(read.error) ||
            Boolean(starting) ||
            status.status === 'running' ||
            status.status === 'unconfigured'
          }
        >
          {starting
            ? 'Starting...'
            : status?.status === 'running'
              ? 'Generating...'
              : 'Generate now'}
        </button>
      </div>
      <section
        aria-label="Harness generation status"
        aria-live="polite"
        className="processing-progress"
      >
        {startError && <p role="alert">{startError}</p>}
        {read.error ? (
          <p role="alert">Generation status is unavailable: {read.error}</p>
        ) : status ? (
          <>
            <p>
              {starting
                ? 'Starting harness proposal generation…'
                : status.message}{' '}
              {status.job_id && (
                <Link to={`/jobs/${status.job_id}`}>View job history</Link>
              )}
            </p>
            {status.started_at && (
              <p className="text-muted-sm">
                Last run: <DateCell date={status.started_at} format="long" />
                {status.device && ` on ${status.device}`}.
              </p>
            )}
            {status.last_success_at && (
              <p className="text-muted-sm">
                Last successful run:{' '}
                <DateCell date={status.last_success_at} format="long" />.
              </p>
            )}
            {status.schedule_enabled === false && (
              <p className="text-muted-sm">Automatic generation is paused.</p>
            )}
            {status.runs_on_device === false && (
              <p className="text-muted-sm">
                Automatic generation is disabled on this device.
              </p>
            )}
          </>
        ) : (
          <p className="text-muted-sm">Checking generation status…</p>
        )}
      </section>
    </>
  );
}
