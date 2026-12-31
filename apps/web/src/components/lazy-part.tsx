import { lazy, Suspense, useState } from "react";
import type { FunctionComponent, ReactNode } from "react";

import { CatchBoundary } from "@tanstack/react-router";

import { useMountLayoutEffect } from "@stll/ui/effects";

// The loader identifies the component, never its props or a mounted instance.
// Keep the type only once its import succeeds. A rejection stays local to the
// failed attempt, and an unmounted caller can be collected with its loader.
type Attempt = {
  Part: ReturnType<typeof lazy>;
  Failure: ({ error }: { error: unknown }) => null;
};
const resolved = new WeakMap<object, Attempt>();

const Ready = ({ notify }: { notify: () => void }) => {
  useMountLayoutEffect(notify);
  return null;
};

const createAttempt = <P extends object>(
  load: () => Promise<{ default: FunctionComponent<P> }>,
) => {
  const known = resolved.get(load);
  if (known) {
    return known;
  }
  let loaded = false;
  const Failure = ({ error }: { error: unknown }) => {
    // Once loaded, the part's existing boundary owns render errors.
    if (loaded) {
      throw error;
    }
    return null;
  };
  const Part = lazy(async () => {
    const module = await load();
    loaded = true;
    resolved.set(load, { Part, Failure });
    return module;
  });
  return { Part, Failure };
};

// Keep the rest of the frame mounted. React caches a rejected import on the
// lazy type, so a retry needs a fresh type as well as a reset boundary.
export const LazyPart = <P extends object>({
  load,
  props,
  failure,
  pending = null,
  onReady,
}: {
  load: () => Promise<{ default: FunctionComponent<P> }>;
  props: P;
  failure: (retry: () => void) => ReactNode;
  pending?: ReactNode;
  onReady?: (() => void) | undefined;
}) => {
  const create = () => createAttempt(load);
  const [attempt, replace] = useState<ReturnType<typeof create> | null>(create);
  if (!attempt) {
    return <>{failure(() => replace(create()))}</>;
  }
  return (
    <Suspense fallback={pending}>
      <CatchBoundary
        getResetKey={() => 0}
        errorComponent={attempt.Failure}
        onCatch={() => replace(null)}
      >
        <attempt.Part {...props} />
        {onReady && <Ready notify={onReady} />}
      </CatchBoundary>
    </Suspense>
  );
};
