import { lazy, Suspense } from "react";

import type { ErrorComponentProps } from "@tanstack/react-router";

import { DefaultErrorComponent } from "@/components/route-components";

const LazyPublicStatutesIndexError = lazy(async () => {
  const module = await import("./-statutes-index-error.impl");
  return { default: module.PublicStatutesIndexError };
});

export const PublicStatutesIndexError = (props: ErrorComponentProps) => (
  <Suspense fallback={<DefaultErrorComponent {...props} />}>
    <LazyPublicStatutesIndexError {...props} />
  </Suspense>
);
