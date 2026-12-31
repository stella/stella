import { createFileRoute, redirect } from "@tanstack/react-router";

import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";

/** One retired research table; its questions are on the results table now. */
export const Route = createFileRoute("/law/cases/research/$tableId")({
  beforeLoad: () => {
    if (import.meta.env.SSR) {
      throw redirect({ to: "/law/cases", replace: true });
    }
  },
  staticData: { redirectTarget: redirectTarget("/law/cases") },
  component: redirectRouteComponent(),
});
