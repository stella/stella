import { lazy, Suspense, useState } from "react";
import type { FunctionComponent, ReactNode } from "react";

import { CatchBoundary } from "@tanstack/react-router";

import { useMountLayoutEffect } from "@stll/ui/effects";

// The loader identifies the component, never its props or a mounted instance.
// Keep the type only once its import succeeds. A rejection stays local to the
// failed attempt, and an unmounted caller can be collected with its loader.
const resolved = new WeakMap<object, ReturnType<typeof lazy>>();

const Ready = ({ notify }: { notify: () => void }) => {
  useMountLayoutEffect(notify);
  return null;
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
  const create = () => {
    const known = resolved.get(load);
    if (known) {
      return known;
    }
    const Loaded = lazy(async () => {
      const module = await load();
      resolved.set(load, Loaded);
      return module;
    });
    return Loaded;
  };
  const [Part, replace] = useState<ReturnType<typeof create> | null>(create);
  if (!Part) {
    return <>{failure(() => replace(create()))}</>;
  }
  return (
    <CatchBoundary
      getResetKey={() => 0}
      errorComponent={() => null}
      onCatch={() => replace(null)}
    >
      <Suspense fallback={pending}>
        <Part {...props} />
        {onReady && <Ready notify={onReady} />}
      </Suspense>
    </CatchBoundary>
  );
};
