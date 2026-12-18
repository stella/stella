import { Temporal } from "temporal-polyfill/full";

export type DebounceOptions = {
  readonly leading?: boolean | undefined;
  readonly maxWait?: number | undefined;
};

export type DebouncerOptions<
  TArgs extends readonly unknown[],
  TResult,
  TTimer = ReturnType<typeof setTimeout>,
> = {
  readonly invoke: (...args: TArgs) => TResult;
  readonly wait: number;
  readonly leading?: boolean | undefined;
  readonly maxWait?: number | undefined;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => TTimer;
  readonly clearTimer?: (handle: TTimer) => void;
};

export type Debouncer<TArgs extends readonly unknown[], TResult> = {
  readonly call: (...args: TArgs) => TResult | undefined;
  readonly cancel: () => void;
  readonly flush: () => TResult | undefined;
  readonly isPending: () => boolean;
  readonly updateConfig: (
    wait: number,
    maxWait: number | undefined,
    leading?: boolean | undefined,
    nextInvoke?: (...args: TArgs) => TResult,
  ) => void;
};

const normalizeWait = (wait: number): number =>
  Number.isFinite(wait) && wait > 0 ? wait : 0;

const normalizeMaxWait = (
  wait: number,
  maxWait: number | undefined,
): number | undefined => {
  if (maxWait === undefined) {
    return undefined;
  }
  const normalized = Number.isFinite(maxWait) && maxWait > 0 ? maxWait : 0;
  return Math.max(wait, normalized);
};

export const createDebouncer = <
  TArgs extends readonly unknown[],
  TResult,
  TTimer = ReturnType<typeof setTimeout>,
>({
  invoke: initialInvoke,
  wait: initialWait,
  leading: initialLeading = false,
  maxWait: initialMaxWait,
  now = () => Temporal.Now.instant().epochMilliseconds,
  setTimer,
  clearTimer,
}: DebouncerOptions<TArgs, TResult, TTimer>): Debouncer<TArgs, TResult> => {
  let invoke = initialInvoke;
  let wait = normalizeWait(initialWait);
  let leading = initialLeading;
  let maxWait = normalizeMaxWait(wait, initialMaxWait);
  let cancelTimer: (() => void) | null = null;
  let pendingArgs: TArgs | null = null;
  let burstStart: number | null = null;
  let lastResult: TResult | undefined;

  const stopTimer = (): void => {
    if (cancelTimer !== null) {
      const stop = cancelTimer;
      cancelTimer = null;
      stop();
    }
  };

  const fire = (): TResult | undefined => {
    stopTimer();
    const args = pendingArgs;
    pendingArgs = null;
    burstStart = null;
    if (args === null) {
      return lastResult;
    }
    lastResult = invoke(...args);
    return lastResult;
  };

  const schedule = (delayMs: number): void => {
    stopTimer();
    const delay = Math.max(0, delayMs);
    const onTimeout = () => {
      cancelTimer = null;
      fire();
    };
    if (setTimer && clearTimer) {
      const handle = setTimer(onTimeout, delay);
      cancelTimer = () => {
        clearTimer(handle);
      };
    } else {
      const handle = setTimeout(onTimeout, delay);
      cancelTimer = () => {
        clearTimeout(handle);
      };
    }
  };

  const call = (...args: TArgs): TResult | undefined => {
    const currentTime = now();
    if (leading && cancelTimer === null && pendingArgs === null) {
      burstStart = currentTime;
      schedule(wait);
      lastResult = invoke(...args);
      return lastResult;
    }
    pendingArgs = args;
    burstStart ??= currentTime;
    if (maxWait !== undefined) {
      const elapsed = currentTime - burstStart;
      if (elapsed >= maxWait) {
        return fire();
      }
      schedule(Math.min(wait, maxWait - elapsed));
      return lastResult;
    }
    schedule(wait);
    return lastResult;
  };

  const cancel = (): void => {
    stopTimer();
    pendingArgs = null;
    burstStart = null;
  };

  const flush = (): TResult | undefined => {
    if (pendingArgs === null) {
      return lastResult;
    }
    return fire();
  };

  const isPending = (): boolean => pendingArgs !== null;

  const updateConfig = (
    nextWait: number,
    nextMaxWait: number | undefined,
    nextLeading?: boolean | undefined,
    nextInvoke?: (...args: TArgs) => TResult,
  ): void => {
    wait = normalizeWait(nextWait);
    maxWait = normalizeMaxWait(wait, nextMaxWait);
    if (nextLeading !== undefined) {
      leading = nextLeading;
    }
    if (nextInvoke !== undefined) {
      invoke = nextInvoke;
    }
  };

  return { call, cancel, flush, isPending, updateConfig };
};
