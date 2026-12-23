import { createFileRoute } from "@tanstack/react-router";

import { publicStatuteSearchSchema } from "@/features/statutes/statute-page-search";
import { loadPublicStatuteRoute } from "@/routes/law/-statute-detail.logic";
import { PublicStatuteVersionPage } from "@/routes/law/-statute-detail.page";
import { StatuteReaderPending } from "@/routes/law/-statute-detail.pending";

/**
 * One consolidation of a statute, addressed by the day its validity window
 * opened. A request that names a day no consolidation opened on, or one that
 * names the text the bare address shows, redirects to the address that text is canonical at.
 */
export const Route = createFileRoute("/law/$country/statutes/$slug/v/$version")(
  {
    validateSearch: publicStatuteSearchSchema,
    // The whole search, not a pick: a canonical redirect re-issues it, and a
    // parameter left out here would be dropped on the way.
    loaderDeps: ({ search }) => search,
    loader: async ({ context: { queryClient }, deps, location, params }) =>
      await loadPublicStatuteRoute({
        hash: location.hash,
        params,
        queryClient,
        search: deps,
      }),
    head: async ({ loaderData }) => {
      if (!loaderData) {
        return { meta: [] };
      }
      const [{ createPublicStatuteHead }, { withReaderFonts }] =
        await Promise.all([
          import("@/routes/law/-statute-detail.logic"),
          import("@/routes/law/-reader-font-head"),
        ]);
      return withReaderFonts(createPublicStatuteHead(loaderData));
    },
    component: PublicStatuteVersionPage,
    pendingComponent: StatuteReaderPending,
  },
);
