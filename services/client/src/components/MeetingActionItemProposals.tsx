import { useState } from 'react';
import { api } from '../api';
import type { MeetingActionItemProposals as ProposalState } from '../api';
import { useApiMutation } from '../hooks/useApiMutation';
import { ButtonLink } from './ButtonLink';
import { DateCell } from './table';

const LABELS: Record<ProposalState['status'], string> = {
  not_queued: 'Not generated',
  pending: 'Queued',
  running: 'Generating proposals',
  done: 'Complete',
  failed: 'Needs attention',
};

export function MeetingActionItemProposals({
  meetingId,
  revision,
  state,
  onChanged,
  disabled = false,
}: {
  meetingId: string;
  revision: number;
  state: ProposalState | null;
  onChanged: () => void;
  disabled?: boolean;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const request = useApiMutation({
    mutationFn: () =>
      api.meetings.requestActionItemProposals(meetingId, revision),
    onSuccess: () => {
      setNotice(
        'Proposal generation queued. Action items stay unchanged until you approve.',
      );
      onChanged();
    },
    onError: (error) => setNotice(error.message),
  });
  const active = state?.status === 'pending' || state?.status === 'running';
  const capacityBlocked =
    state?.status !== 'done' &&
    state?.error_type === 'ActionItemContextTooLarge';
  const timedOut =
    state?.error_type === 'ModelCallTimeoutError' ||
    state?.error_type === 'StageNoProgressTimeout';

  return (
    <section
      className="card"
      aria-labelledby="meeting-action-item-proposals-title"
    >
      <h3 className="section-title" id="meeting-action-item-proposals-title">
        Proposed Action Items
      </h3>
      <p>
        {state ? LABELS[state.status] : 'Loading proposal status…'}
        {state?.status === 'done'
          ? ` · ${state.proposal_count} proposals saved`
          : ''}
      </p>
      {state?.status === 'done' && state.reason && (
        <p className="text-muted-sm">{state.reason}</p>
      )}
      {state?.status !== 'done' && state?.candidate_count !== undefined && (
        <p className="text-muted-sm">
          {state.candidate_count} candidates found ·{' '}
          {state.candidates_checked ?? 0} checked ·{' '}
          {state.comparisons_checked ?? 0} comparisons saved
        </p>
      )}
      {active && state?.phase === 'filtering' && (
        <p className="text-muted-sm">
          Checking candidates against existing work.
        </p>
      )}
      {capacityBlocked && (
        <p className="text-muted-sm" role="status">
          The meeting summary or saved task history is too large to compare
          completely; no partial matching was performed.
        </p>
      )}
      {state?.status === 'failed' && !capacityBlocked && (
        <p className="text-muted-sm">
          {timedOut
            ? 'The model took too long to respond. '
            : 'Proposal generation could not finish. '}
          {state.can_resume
            ? 'Retry continues from saved progress.'
            : 'Retry starts a fresh analysis.'}
        </p>
      )}
      {state?.status === 'pending' &&
        state.next_attempt_at &&
        state.attempts > 0 && (
          <p className="text-muted-sm">
            Next attempt:{' '}
            <DateCell date={state.next_attempt_at} format="long" />
          </p>
        )}
      <div className="flex-wrap" style={{ gap: 8 }}>
        <button
          className="btn"
          disabled={
            disabled ||
            !state ||
            !state.worker_available ||
            active ||
            request.loading
          }
          onClick={() => request.mutate()}
        >
          {request.loading
            ? 'Queuing…'
            : active
              ? 'Generating proposals…'
              : state?.status === 'failed'
                ? 'Retry Action Item proposals'
                : 'Propose action items'}
        </button>
        <ButtonLink to="/action-items/proposals?status=pending">
          Review proposed action items
        </ButtonLink>
      </div>
      {state && !state.worker_available && (
        <p className="text-muted-sm">
          Enable a meeting ingestion job in Jobs to generate proposals.
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
