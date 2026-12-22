import * as v from "valibot";

import { APP_CITATION_PAGE_SCHEMA } from "../shared/generated/contracts";
import type { CitationPage } from "../shared/generated/contracts";

export type { CitationPage };

export const parseCitationPage = (payload: unknown) => {
  const parsed = v.safeParse(APP_CITATION_PAGE_SCHEMA, payload);
  return parsed.success ? parsed.output : undefined;
};

const savedCitationReasons = v.object({
  citations: v.array(v.object({ textIncompleteReason: v.unknown() })),
});

// Saved chat parts carry the original tool result but load today's app bundle.
// Translate only the old reason, then validate the entire page as usual.
export const parsePresentedCitationPage = (payload: unknown) => {
  const page = parseCitationPage(payload);
  if (page !== undefined || !v.is(savedCitationReasons, payload)) {
    return page;
  }
  return parseCitationPage({
    ...payload,
    citations: payload.citations.map((citation) =>
      citation.textIncompleteReason === "not_published"
        ? { ...citation, textIncompleteReason: "not_served" }
        : citation,
    ),
  });
};
