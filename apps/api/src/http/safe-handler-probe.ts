/**
 * Sees every handler a safe factory defines and the detached work it starts.
 * Production installs none: a handler is used as it was defined. The test
 * preload installs one that compares the database around refused requests.
 */
type SafeHandlerProbe = {
  /** Answers the handler to use in place of the defined one. */
  defined: <THandler extends object>(handler: THandler) => THandler;
  /** Told of work that goes on after its caller returned. */
  detached: (work: Promise<unknown>) => void;
};

let installed: SafeHandlerProbe | undefined;

/** Installs the probe for the handlers this process defines from here on. */
export const installSafeHandlerProbe = (probe: SafeHandlerProbe): void => {
  installed = probe;
};

export const probedHandler = <THandler extends object>(
  handler: THandler,
): THandler => installed?.defined(handler) ?? handler;

export const probeDetachedWork = (work: Promise<unknown>): void => {
  installed?.detached(work);
};
