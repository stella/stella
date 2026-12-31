import type { ErrorComponentProps } from "@tanstack/react-router";

import { LazyPart } from "@/components/lazy-part";
import { DefaultErrorComponent } from "@/components/route-components";

const load = async () => {
  const module = await import("./-case-law-index-error.impl");
  return { default: module.PublicCaseLawIndexError };
};

export const PublicCaseLawIndexError = (props: ErrorComponentProps) => (
  <LazyPart
    load={load}
    props={props}
    failure={() => <DefaultErrorComponent {...props} />}
  />
);
