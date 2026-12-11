export type AssistantAction = {
  id: string;
  call_id?: string;
  turn_id?: string;
  message_id?: number | null;
  name: string;
  status: string;
  arguments: Record<string, unknown>;
  result: string | null;
  expires_at: string;
};
export function ActionReceiptCard({
  action,
  busy,
  workingAction,
  onDecision,
}: {
  action: AssistantAction;
  busy: boolean;
  workingAction: string;
  onDecision: (action: AssistantAction, apply: boolean) => void;
}) {
  let message = '';
  let notApplied = false;
  if (action.result) {
    try {
      const result: unknown = JSON.parse(action.result);
      if (typeof result === 'string') message = result;
      else if (result && typeof result === 'object' && 'message' in result) {
        if (typeof result.message === 'string') message = result.message;
        notApplied = 'not_applied' in result && result.not_applied === true;
      }
    } catch {
      message = action.result;
    }
  }
  const labels: Record<string, string> = {
    pending: 'Review this change before applying it.',
    executing: 'Applying…',
    completed: 'Completed',
    failed: notApplied ? 'Not applied' : 'Failed',
    uncertain: 'Outcome unconfirmed',
    cancelled: 'Cancelled',
    expired: 'Confirmation expired',
  };
  return (
    <article className="assistant-action">
      <strong>{action.name}</strong>
      <p>{labels[action.status] ?? 'Status unavailable'}</p>
      {message && ['failed', 'uncertain'].includes(action.status) && (
        <p className="assistant-action-message">{message.slice(0, 500)}</p>
      )}
      <details open={action.status === 'pending'}>
        <summary>Details</summary>
        <pre>{JSON.stringify(action.arguments, null, 2)}</pre>
        {action.result && <pre>{action.result}</pre>}
      </details>
      {action.status === 'pending' && (
        <>
          <small>
            Expires {new Date(action.expires_at).toLocaleTimeString()}
          </small>
          <div className="assistant-action-buttons">
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              disabled={busy || Boolean(workingAction)}
              onClick={() => void onDecision(action, true)}
            >
              Apply
            </button>
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              disabled={Boolean(workingAction)}
              onClick={() => void onDecision(action, false)}
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </article>
  );
}
