import { lazy, Suspense } from "react";

import type { ErrorComponentProps } from "@tanstack/react-router";

import { DefaultErrorComponent } from "@/components/route-components";

const LazyPublicCaseLawIndexError = lazy(async () => {
  const module = await import("./-case-law-index-error.impl");
  return { default: module.PublicCaseLawIndexError };
});

export const PublicCaseLawIndexError = (props: ErrorComponentProps) => (
  <Suspense fallback={<DefaultErrorComponent {...props} />}>
    <LazyPublicCaseLawIndexError {...props} />
  </Suspense>
);
