/**
 * Wait for a delay, or until `signal` aborts, whichever comes first. An abort
 * ends the wait early and is not an error, so a caller whose wait is merely
 * cut short has no rejection to catch. Either way the timer and the listener
 * are released.
 */
export const sleepUntilAborted = async (
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> => {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
};
