import { createFileRoute, Outlet } from "@tanstack/react-router";

import { PageNotFound } from "@/components/route-components";
import { pageTitle } from "@/lib/page-title";
import {
  APP_FRAME_SCOPE,
  MEMBER_PROVIDER_SCOPES,
} from "@/routes/-app-frame-scope";
import {
  loadProtectedContext,
  prefetchProtectedShell,
} from "@/routes/-protected-guard";
import { LeafPendingView } from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";
import { isKnowledgeSignedInOnly } from "@/routes/-signed-in-guard-routes";

// Knowledge sits beside the signed-in routes rather than under them, so it can
// be readable without an account. Until that is switched on it keeps exactly
// their guard: no session sends the visitor to sign in, no organization to
// pick one, and nothing renders on the server. Once it is on, the layout does
// no data work at all; each section picks what to show after the session is
// known, and the root picks the frame the same way.
const guarded = isKnowledgeSignedInOnly();

export const Route = createFileRoute("/knowledge")({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "navigation.knowledge",
      to: "/knowledge",
    }),
    appFrame: APP_FRAME_SCOPE.knowledge,
    providerScopes: MEMBER_PROVIDER_SCOPES,
  },
  // Off behind sign-in; otherwise the root's public-path rule decides, since
  // a route cannot render on the server where its parent does not.
  ssr: !guarded,
  beforeLoad: async (args) =>
    guarded ? await loadProtectedContext(args) : { user: undefined },
  loader: async (args) => {
    if (isKnowledgeSignedInOnly()) {
      await prefetchProtectedShell(args);
    }
  },
  head: () => ({
    meta: [{ title: pageTitle("navigation.knowledge") }],
  }),
  component: KnowledgeLayout,
  // A layout: while the protected shell loads, the section's own pending
  // view stands in the Knowledge frame, not a generic block.
  pendingComponent: LeafPendingView,
  notFoundComponent: PageNotFound,
});

function KnowledgeLayout() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Outlet />
    </div>
  );
}
