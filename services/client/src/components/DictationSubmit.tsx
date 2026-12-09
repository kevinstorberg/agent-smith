export function DictationSubmit({
  active,
  disabled,
  label = 'Send',
  className = 'btn btn-primary',
}: {
  active: boolean;
  disabled: boolean;
  label?: string;
  className?: string;
}) {
  return active ? (
    <span className="text-muted-sm dictation-submit-hint">
      Enter to send · Shift+Enter for a new line
    </span>
  ) : (
    <button className={className} type="submit" disabled={disabled}>
      {label}
    </button>
  );
}
