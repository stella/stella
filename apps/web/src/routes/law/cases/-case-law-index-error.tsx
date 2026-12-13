import { lazy, Suspense } from "react";

import type { ErrorComponentProps } from "@tanstack/react-router";

const LazyPublicCaseLawIndexError = lazy(async () => {
  const module = await import("./-case-law-index-error.impl");
  return { default: module.PublicCaseLawIndexError };
});

export const PublicCaseLawIndexError = (props: ErrorComponentProps) => (
  <Suspense fallback={null}>
    <LazyPublicCaseLawIndexError {...props} />
  </Suspense>
);
