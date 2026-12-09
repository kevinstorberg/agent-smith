export async function withSubmissionLock<T>(
  lock: { current: boolean },
  submit: () => Promise<T>,
): Promise<T | undefined> {
  if (lock.current) return;
  lock.current = true;
  try {
    return await submit();
  } finally {
    lock.current = false;
  }
}
