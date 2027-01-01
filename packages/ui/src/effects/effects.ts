// The sanctioned React effect hooks, and the only module outside
// `./dom.ts` that may call a raw effect or write state from one
// (no-raw-use-effect, no-effect-state-write). Every other React file
// reaches effects through these names, so each remaining effect is a
// greppable, explicit sync with something outside React.
//
// Excluded from the React Compiler (REACT_COMPILER_EXCLUDE): the wrappers
// take opaque callbacks and dependency arrays, and every identity they hand
// out is kept stable by hand, so they behave the same compiled or not (the
// desktop app, the package's own tests and outside consumers run them
// uncompiled). The wrappers forward their callers' dependency arrays
// verbatim, so exhaustive-deps is off here by configuration (oxlint.config.ts)
// and on at every call site. Full rationale: /conventions-use-effect.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  DependencyList,
  Dispatch,
  EffectCallback,
  RefObject,
  SetStateAction,
} from "react";

import { Temporal } from "temporal-polyfill/full";

import {
  createDebouncer,
  type DebounceOptions,
  type Debouncer,
} from "./debouncer";

export type { DebounceOptions };

/**
 * Setup/teardown synchronization with an external system, once per mount.
 * Use for DOM imperatives (focus, scroll), third-party widget lifecycles,
 * and browser-API subscriptions. To start fresh when an id changes, remount
 * with a `key` instead of adding a dependency here.
 */
export const useMountEffect = (effect: EffectCallback): void => {
  useEffect(effect, []);
};

/**
 * Push a *changing* React value into an external system when it changes
 * (e.g. an imperative editor's zoom or content). Every call must be an
 * external-system sync — never derived state, an event relay, or data
 * fetching.
 */
export const useExternalSyncEffect = (
  effect: EffectCallback,
  deps: DependencyList,
): void => {
  useEffect(effect, deps);
};

/**
 * The layout twin of `useExternalSyncEffect`: a host write that must land
 * before the browser paints (scroll anchoring, zoom, a class toggle, an
 * animated value, registering with a registry other layout effects read).
 * Never React state: a value measured from the DOM goes through
 * `useLayoutMeasurement` (`@stll/ui/effects-dom`).
 */
export const useLayoutSyncEffect = (
  effect: EffectCallback,
  deps: DependencyList,
): void => {
  useLayoutEffect(effect, deps);
};

/** The mount-only layout twin: a registration or host write before paint. */
export const useMountLayoutEffect = (effect: EffectCallback): void => {
  useLayoutEffect(effect, []);
};

/**
 * A ref that always holds the latest committed value, readable from
 * event handlers, imperative bridges, and async paths without making
 * them depend on the value.
 *
 * The write happens in a layout effect, so readers see the value of the
 * last committed render. Never read the returned ref during render;
 * derive render output from the value directly instead. Replaces
 * hand-written render-body mirrors (`ref.current = value`), which
 * `no-ref-mirror` bans.
 */
export const useLatest = <T>(value: T): RefObject<T> => {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
};

/**
 * A function with one identity for the component's lifetime that always
 * calls the latest committed `fn`. Hand it to systems outside React's
 * render and effect lifecycle: query contexts, imperative editor bridges,
 * external emitters, listeners registered by an effect.
 *
 * Never call it during render. It switches to the new `fn` on passive-effect
 * timing: until the commit's passive effects run, it still calls the previous
 * one. Layout timing would let a child's layout effect call a callback from
 * a render that has not finished committing, which feeds loops in editors
 * that call back synchronously.
 */
export const useLatestCallback = <A extends unknown[], R>(
  fn: (...args: A) => R,
): ((...args: A) => R) => {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  }, [fn]);
  const [stable] = useState(
    () =>
      (...args: A): R =>
        latest.current(...args),
  );
  return stable;
};

/**
 * Finish the commit that changes `key`, passive effects included, before the
 * browser handles another event. For a component that stays mounted while what
 * it edits changes, a transition included.
 *
 * React runs a commit's remaining effects at once when a layout effect updates
 * state (https://react.dev/reference/react/useLayoutEffect#caveats), which costs
 * one more render per change. A mount needs none: its callbacks are its first.
 */
export const useWholeCommitOnChange = (key: string): void => {
  const [, setCommittedKey] = useState(key);
  useLayoutEffect(() => {
    setCommittedKey(key);
  }, [key]);
};

/**
 * Whether the component is mounted, for async continuations that must not
 * act after it unmounts. Read it from callbacks, never during render.
 */
export const useIsMounted = (): (() => boolean) => {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [isMounted] = useState(() => () => mounted.current);
  return isMounted;
};

/**
 * `false` on the first render, `true` from the render after mount: the one
 * mount latch, for work that must not start before the component commits
 * (a chrome query whose fetch could otherwise resolve on a fiber that has
 * not mounted yet). It costs one extra render per mount and never more.
 */
export const useHasMounted = (): boolean => {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return mounted;
};

/** A value `useKeyedState` can key on: compared with `Object.is`. */
export type StateKey = string | number | boolean | null | undefined;

const isUpdater = <T>(action: SetStateAction<T>): action is (value: T) => T =>
  typeof action === "function";

const isInitializer = <T>(initial: T | (() => T)): initial is () => T =>
  typeof initial === "function";

/**
 * Local state that starts over from `initial` whenever `key` changes: the
 * draft of the record whose id is `key`, a selection that belongs to one
 * result set. Prefer remounting with `key` when the whole subtree may start
 * over; use this when sibling state must survive the reset.
 *
 * It replaces an effect that resets state when a prop changes. The reset
 * happens during the render that sees the new key, before anything
 * commits, so no stale value is ever shown and no extra commit happens.
 * For a record backed by a replaceable resource, pass [key, resource], where
 * the resource is any object: a stable ref, the bytes of a file. The pair is
 * compared by parts. Never allocate a fresh resource per render.
 * The setter stays stable until the key changes. A retained setter cannot
 * write into another visit, even after the original key returns. Include
 * the setter in dependencies of subscriptions that write to this state.
 */
export const useKeyedState = <T>(
  scope: StateKey | readonly [StateKey, object],
  initial: T | (() => T),
): readonly [T, Dispatch<SetStateAction<T>>] => {
  const [key, resource] =
    typeof scope === "object" && scope !== null
      ? scope
      : ([scope, undefined] as const);
  type Slot = {
    key: StateKey;
    resource: object | undefined;
    value: T;
    setValue: Dispatch<SetStateAction<T>>;
  };
  const createSlot = (): Slot => {
    const setValue = (action: SetStateAction<T>) => {
      setSlot((current) => {
        // Compare at update time, before invoking even a functional updater.
        // Key equality alone would accept work from an earlier A in A → B → A.
        if (current.setValue !== setValue) {
          return current;
        }
        const value = isUpdater(action) ? action(current.value) : action;
        return Object.is(value, current.value)
          ? current
          : { key, resource, value, setValue };
      });
    };
    return {
      key,
      resource,
      value: isInitializer(initial) ? initial() : initial,
      setValue,
    };
  };
  const [slot, setSlot] = useState(createSlot);
  if (!Object.is(slot.key, key) || slot.resource !== resource) {
    const next = createSlot();
    setSlot(next);
    return [next.value, next.setValue];
  }
  return [slot.value, slot.setValue];
};

// One shared clock per interval: every component reading `useNow(ms)` ticks
// from the same timer, which runs only while one of them is mounted.
type Clock = {
  now: number;
  readonly listeners: Set<() => void>;
  readonly tick: () => void;
  timer: ReturnType<typeof setInterval> | null;
};
const clocks = new Map<number, Clock>();
const clockSubscriptions = new Map<
  number,
  (onChange: () => void) => () => void
>();

const clockFor = (intervalMs: number): Clock => {
  const existing = clocks.get(intervalMs);
  if (existing) {
    return existing;
  }
  const created: Clock = {
    now: Temporal.Now.instant().epochMilliseconds,
    listeners: new Set(),
    tick: () => {
      created.now = Temporal.Now.instant().epochMilliseconds;
      for (const listener of created.listeners) {
        listener();
      }
    },
    timer: null,
  };
  clocks.set(intervalMs, created);
  return created;
};

// Starts the clock's timer and hands the handle back to the subscription
// that owns it, which clears it when the last listener leaves.
const startClock = (
  clock: Clock,
  intervalMs: number,
): ReturnType<typeof setInterval> => setInterval(clock.tick, intervalMs);

// The clock's time for a render. A clock nobody has subscribed to since it
// last ticked is refreshed first, so a component mounting after a pause does
// not render a stale time; it changes only once a whole interval has passed,
// so React's repeated snapshot reads within one render agree.
const readClock = (intervalMs: number): number => {
  const clock = clockFor(intervalMs);
  const current = Temporal.Now.instant().epochMilliseconds;
  if (clock.timer === null && current - clock.now >= intervalMs) {
    clock.now = current;
  }
  return clock.now;
};

const subscribeClock = (intervalMs: number) => {
  const existing = clockSubscriptions.get(intervalMs);
  if (existing) {
    return existing;
  }
  const subscribe = (onChange: () => void) => {
    const clock = clockFor(intervalMs);
    clock.listeners.add(onChange);
    if (clock.timer === null) {
      clock.now = Temporal.Now.instant().epochMilliseconds;
      clock.timer = startClock(clock, intervalMs);
      // The timer stands still while the device sleeps or the page is hidden.
      globalThis.addEventListener("focus", clock.tick);
      document.addEventListener("visibilitychange", clock.tick);
    }
    return () => {
      clock.listeners.delete(onChange);
      if (clock.listeners.size === 0 && clock.timer !== null) {
        clearInterval(clock.timer);
        clock.timer = null;
        globalThis.removeEventListener("focus", clock.tick);
        document.removeEventListener("visibilitychange", clock.tick);
      }
    };
  };
  clockSubscriptions.set(intervalMs, subscribe);
  return subscribe;
};

/**
 * The current time in epoch milliseconds, redrawn every `intervalMs` while the
 * component is mounted: for elapsed times and relative timestamps. Replaces
 * an effect that sets "now" on mount and on every tick.
 *
 * A server-rendered component that shows the time passes `serverNow`, the
 * timestamp the server rendered with (serialized into the page): the server
 * render and hydration both use it, so they match, and the live clock takes
 * over once the component subscribes.
 */
export const useNow = (intervalMs: number, serverNow?: number): number =>
  useSyncExternalStore(
    subscribeClock(intervalMs),
    () => readClock(intervalMs),
    () => serverNow ?? readClock(intervalMs),
  );

/**
 * What `read` makes of the current time, such as a calendar day. Every render
 * reads the clock itself, never the time of the last tick, so a component that
 * mounts just after a change starts on the new value. `read` returns the same
 * primitive until its answer changes; a running time belongs in `useNow`.
 */
export const useClockReading = <T extends boolean | number | string>(
  intervalMs: number,
  read: () => T,
): T => useSyncExternalStore(subscribeClock(intervalMs), read, read);

export type DebouncedCallback<TArgs extends readonly unknown[], TResult> = ((
  ...args: TArgs
) => TResult | undefined) & {
  readonly cancel: () => void;
  readonly flush: () => TResult | undefined;
  readonly isPending: () => boolean;
};

const createDebouncedCallable = <TArgs extends readonly unknown[], TResult>(
  debouncer: Debouncer<TArgs, TResult>,
): DebouncedCallback<TArgs, TResult> => {
  const callable = (...args: TArgs): TResult | undefined =>
    debouncer.call(...args);
  callable.cancel = () => debouncer.cancel();
  callable.flush = () => debouncer.flush();
  callable.isPending = () => debouncer.isPending();
  return callable;
};

/**
 * Trailing-edge debounced callback with optional `maxWait`, `cancel`, `flush`,
 * and `isPending`. The returned function identity stays stable across renders
 * while invoking the latest committed callback, and pending timers are
 * cancelled on unmount without an implicit flush.
 */
export const useDebouncedCallback = <
  TArgs extends readonly unknown[],
  TResult = void,
>(
  callback: (...args: TArgs) => TResult,
  wait: number,
  options?: DebounceOptions,
): DebouncedCallback<TArgs, TResult> => {
  const maxWait = options?.maxWait;
  const leading = options?.leading;

  const stateRef = useRef<{
    debouncer: Debouncer<TArgs, TResult>;
    callable: DebouncedCallback<TArgs, TResult>;
  } | null>(null);

  if (stateRef.current === null) {
    const debouncer = createDebouncer<TArgs, TResult>({
      invoke: callback,
      wait,
      maxWait,
      leading,
    });
    stateRef.current = {
      debouncer,
      callable: createDebouncedCallable(debouncer),
    };
  }

  // `effects.ts` is excluded from React Compiler; keeping callback and config
  // current during render ensures layout-effect cleanups that flush during a
  // prop transition (before layout setups run) observe the new render's handler.
  stateRef.current.debouncer.updateConfig(wait, maxWait, leading, callback);

  useEffect(
    () => () => {
      stateRef.current?.debouncer.cancel();
    },
    [],
  );

  return stateRef.current.callable;
};

/**
 * Returns a debounced mirror of `value` that settles after `wait` ms of quiet.
 * Returns `value` synchronously on the first render and cancels any pending
 * update if `value` reverts to the current debounced value (`Object.is`).
 */
export const useDebouncedValue = <T>(
  value: T,
  wait: number,
  options?: DebounceOptions,
): T => {
  const [debounced, setDebounced] = useState<T>(value);
  const schedule = useDebouncedCallback(
    (next: T) => {
      setDebounced(next);
    },
    wait,
    options,
  );

  useEffect(() => {
    if (Object.is(value, debounced)) {
      schedule.cancel();
      return;
    }
    schedule(value);
  }, [value, debounced, schedule]);

  return debounced;
};
