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
  return (
    <article className="assistant-action">
      <strong>{action.name}</strong>
      <p>
        {action.status === 'pending'
          ? 'Review this change before applying it.'
          : action.status}
      </p>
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
