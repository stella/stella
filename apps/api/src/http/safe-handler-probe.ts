/**
 * Sees every handler a safe factory defines, every tool call and the detached
 * work they start. Production installs none: both run as they were defined. The test
 * preload installs one that compares the database around refused requests.
 */
type SafeHandlerProbe = {
  /** Answers the handler to use in place of the defined one. */
  defined: <THandler extends object>(handler: THandler) => THandler;
  /** Runs one tool call; its answer says itself whether it was refused. */
  toolCall: <TAnswer>(
    toolName: string,
    run: () => Promise<TAnswer>,
  ) => Promise<TAnswer>;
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

export const probedToolCall = async <TAnswer>(
  toolName: string,
  run: () => Promise<TAnswer>,
): Promise<TAnswer> =>
  installed === undefined
    ? await run()
    : await installed.toolCall(toolName, run);

export const probeDetachedWork = (work: Promise<unknown>): void => {
  installed?.detached(work);
};
