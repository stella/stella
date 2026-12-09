// Passive regression fixture for
// `public-law-document-window/public-law-document-window`. The specifiers
// are relative so they resolve to the app modules from this directory.

// oxlint-disable-next-line public-law-document-window/public-law-document-window
import { api } from "../../apps/web/src/lib/api";
// oxlint-disable-next-line public-law-document-window/public-law-document-window
import * as statuteReads from "../../apps/web/src/features/statutes/queries/statutes";
import {
  publicStatuteOptions,
  // oxlint-disable-next-line public-law-document-window/public-law-document-window
  statuteOptions as wholeStatute,
  // expect-clean: public-law-document-window/public-law-document-window
  statuteBySlugOptions,
  // expect-clean: public-law-document-window/public-law-document-window
  type PublicStatute,
} from "../../apps/web/src/features/statutes/queries/statutes";

import {
  // oxlint-disable-next-line public-law-document-window/public-law-document-window
  decisionOptions as wholeDecision,
  // expect-clean: public-law-document-window/public-law-document-window
  decisionPageOptions,
} from "../../apps/web/src/features/case-law/queries/decisions";

// oxlint-disable-next-line public-law-document-window/public-law-document-window
export { statuteOptions } from "../../apps/web/src/features/statutes/queries/statutes";

export const loadWhole = async (documentId: string) => {
  // oxlint-disable-next-line public-law-document-window/public-law-document-window
  const reads = await import("../../apps/web/src/features/statutes/queries/statutes");
  return reads.statuteOptions(documentId);
};

export const fixtureReads = (statute: PublicStatute) => [
  api,
  statuteReads,
  wholeStatute(statute.id),
  publicStatuteOptions(statute.id),
  statuteBySlugOptions({ country: statute.country, slug: "act" }),
  wholeDecision(statute.id),
  decisionPageOptions({ kind: "id", decisionId: statute.id }),
];
