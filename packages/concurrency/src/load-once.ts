/**
 * Share initialization of a process-local resource. A failed attempt reaches
 * all its waiters and leaves the next caller free to retry. Never share
 * request-scoped reads or cancellation through this helper.
 */
export const loadOnce = <Value>(
  load: () => Promise<Value>,
  keep: (value: Value) => boolean = () => true,
) => {
  let pending: Promise<Value> | undefined;
  const initialize = async () => {
    let accepted = false;
    try {
      // Publish the flight before invoking even a synchronously throwing loader.
      const value = await Promise.resolve().then(load);
      accepted = keep(value);
      return value;
    } finally {
      if (!accepted) {
        pending = undefined;
      }
    }
  };
  return async () => await (pending ??= initialize());
};
