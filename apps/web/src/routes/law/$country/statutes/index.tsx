import { createFileRoute, notFound, redirect } from "@tanstack/react-router";

import { statutesIndexSearchSchema } from "@/features/statutes/statute-index-search.schema";
import { isPublicStatuteCountry } from "@/lib/statutes/statute-route";
import { loadPublicStatutesIndex } from "@/routes/law/-statutes-index.logic";

import { PublicStatutesIndex } from "./-index.page";
import { PublicStatutesIndexPending } from "./-index.pending";
import { PublicStatutesIndexError } from "./-statutes-index-error";

export const Route = createFileRoute("/law/$country/statutes/")({
  validateSearch: statutesIndexSearchSchema,
  loaderDeps: ({ search }) => search,
  // A page the chain of cursors does not reach redirects to the deepest one
  // that does, as the case-law results do: server-side, so a crawler and a
  // no-JS reader get a real redirect instead of page 3 under a page-40 URL.
  beforeLoad: async ({ context: { queryClient }, params, search }) => {
    if (!isPublicStatuteCountry(params.country)) {
      notFound({ throw: true });
      return;
    }
    const { resolveReachableStatutesIndexPage } =
      await import("@/routes/law/-statutes-index.logic");
    const page = await resolveReachableStatutesIndexPage({
      country: params.country,
      queryClient,
      search,
    });
    if (search.page !== page) {
      redirect({
        to: "/law/$country/statutes",
        params: { country: params.country },
        search: { ...search, page },
        replace: true,
        throw: true,
      });
    }
  },
  loader: async ({ cause, context: { queryClient }, deps, params }) =>
    await loadPublicStatutesIndex({
      cause,
      country: params.country,
      queryClient,
      search: deps,
    }),
  head: async ({ loaderData, match, params }) => {
    const { createStatutesIndexHead } =
      await import("@/routes/law/-statutes-index.logic");
    return createStatutesIndexHead({
      country: params.country,
      search: match.search,
      statutes: loaderData?.statutes ?? [],
    });
  },
  errorComponent: PublicStatutesIndexError,
  // One page, two states, as the case-law results: only a cold arrival
  // renders the pending one, and what waits there is the page's own shell
  // with its faces and the grid in skeleton.
  component: PublicStatutesIndex,
  pendingComponent: PublicStatutesIndexPending,
});
