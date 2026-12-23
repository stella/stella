import { createContext, use, useState } from "react";
import type { ReactNode } from "react";

import { useRouter, useRouterState } from "@tanstack/react-router";
import type { AnyRouteMatch } from "@tanstack/react-router";

import { useHydrated } from "@/hooks/use-hydrated";

type PageMatch = {
  readonly routeId: string;
  readonly staticData: AnyRouteMatch["staticData"];
};

const HydrationMatchesContext = createContext<readonly PageMatch[] | null>(
  null,
);

/**
 * Keeps the matches the server rendered. The document hydrates before its
 * Suspense boundaries, and a root guard may redirect in between; a boundary
 * that then hydrates has to draw the server's page once more, not the target.
 * Only what names the page is kept: a match also holds its loader's data.
 */
export const HydrationMatchesProvider = ({
  children,
}: {
  children: ReactNode;
}) => {
  const router = useRouter();
  const [matches] = useState(() =>
    router.state.matches.map(({ routeId, staticData }) => ({
      routeId,
      staticData,
    })),
  );
  return (
    <HydrationMatchesContext value={matches}>
      {children}
    </HydrationMatchesContext>
  );
};

/** The server's matches while the caller hydrates, the live ones after. */
export const useHydrationSafeMatches = (): readonly PageMatch[] => {
  const hydrated = useHydrated();
  const live = useRouterState({ select: (state) => state.matches });
  const rendered = use(HydrationMatchesContext);
  return hydrated ? live : (rendered ?? live);
};
