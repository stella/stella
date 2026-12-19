import { useRef, useState } from "react";

import type { useAsyncOwner } from "./use-async-owner";

const FORM_LIFETIME = Symbol("form");

type SingleFlight = {
  /**
   * Run `submit` unless one is already in flight. The guard is set before
   * the first await, so a second click or Enter in the same frame, before a
   * re-render disables the button, is ignored instead of creating twice.
   */
  run: <T>(submit: () => Promise<T>) => Promise<T | undefined>;
  /**
   * The same guard for a callback-style `mutation.mutate`: `start` receives
   * `settled`, which it passes as the call's `onSettled` (and calls itself
   * on any early return).
   */
  runSettled: (start: (settled: () => void) => void) => Promise<void>;
  /** For the submit control's disabled and loading state. */
  pending: boolean;
  /** Event handlers can run before React commits the pending render. */
  isPending: () => boolean;
};

/** One in-flight submit per form: every create form submits through this. */
export const useSingleFlight = (
  owner?: ReturnType<typeof useAsyncOwner>,
): SingleFlight => {
  const token = owner?.id ?? FORM_LIFETIME;
  const inFlight = useRef<symbol | null>(null);
  const [active, setActive] = useState<symbol | null>(null);

  const run = async <T>(submit: () => Promise<T>) => {
    if (inFlight.current === token || owner?.isCurrent() === false) {
      return undefined;
    }
    inFlight.current = token;
    setActive(token);
    try {
      return await submit();
    } finally {
      // An earlier visit can settle after a new form has already submitted.
      if (inFlight.current === token) {
        inFlight.current = null;
        setActive(null);
      }
    }
  };

  const runSettled = async (start: (settled: () => void) => void) => {
    await run(async () => {
      const done = Promise.withResolvers<undefined>();
      start(() => done.resolve(undefined));
      await done.promise;
    });
  };

  return {
    run,
    runSettled,
    pending: active === token,
    isPending: () => inFlight.current === token,
  };
};
