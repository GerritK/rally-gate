/** How long after an action its button, or whatever took its place, ignores taps. */
export const TAP_LOCK_MS = 700;

/**
 * Runs `action` with `busy` set to `id`, and nothing while it is still set. It
 * clears only a moment after the answer: the answer puts the next car, or
 * another button, right under the finger, and a double tap would hit that.
 */
export async function withTapLock(
  busy: { value: string | null },
  id: string,
  action: () => Promise<unknown>,
): Promise<void> {
  if (busy.value) return;
  busy.value = id;
  try {
    await action();
  } finally {
    setTimeout(() => (busy.value = null), TAP_LOCK_MS);
  }
}
