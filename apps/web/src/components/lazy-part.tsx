import { lazy, Suspense, useState } from "react";
import type { FunctionComponent, ReactNode } from "react";

import { CatchBoundary } from "@tanstack/react-router";

// Keep the rest of the frame mounted. React caches a rejected import on the
// lazy type, so a retry needs a fresh type as well as a reset boundary.
export const LazyPart = <P extends object>({
  load,
  props,
  failure,
  pending = null,
}: {
  load: () => Promise<{ default: FunctionComponent<P> }>;
  props: P;
  failure: (retry: () => void) => ReactNode;
  pending?: ReactNode;
}) => {
  const create = () => lazy(load);
  const [Part, replace] = useState(create);
  return (
    <CatchBoundary
      getResetKey={() => Part}
      errorComponent={() => <>{failure(() => replace(create()))}</>}
    >
      <Suspense fallback={pending}>
        <Part {...props} />
      </Suspense>
    </CatchBoundary>
  );
};
