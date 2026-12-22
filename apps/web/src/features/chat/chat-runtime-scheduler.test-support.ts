/** The emits the runtime asked for and has not cancelled, run by the test. */
export type ManualScheduler = {
  pending: () => number;
  run: () => void;
  schedule: (callback: () => void) => () => void;
};

export const createManualScheduler = (): ManualScheduler => {
  const callbacks = new Set<() => void>();
  return {
    pending: () => callbacks.size,
    run: () => {
      for (const scheduled of [...callbacks]) {
        callbacks.delete(scheduled);
        scheduled();
      }
    },
    schedule: (callback) => {
      callbacks.add(callback);
      return () => {
        callbacks.delete(callback);
      };
    },
  };
};
