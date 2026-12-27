import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";

import { readMatterLinkDecisions } from "./matter-link-decisions";
import { readWithdrawnCopyProjection } from "./withdrawn-copy-read";

/** The case number of each decision the corpus still publishes, by its id. */
export type ReadLinkedDecisionNames = (
  decisionIds: readonly SafeId<"caseLawDecision">[],
) => Promise<ReadonlyMap<string, string>>;

/** A withdrawn decision keeps no name anywhere, so it is left out. */
export const createReadLinkedDecisionNames =
  (caseLawDb: CaseLawPublicReadDb): ReadLinkedDecisionNames =>
  async (decisionIds) => {
    if (decisionIds.length === 0) {
      return new Map();
    }
    const [decisions, withdrawal] = await Promise.all([
      readMatterLinkDecisions(caseLawDb, decisionIds),
      readWithdrawnCopyProjection({ values: null, decisionIds, caseLawDb }),
    ]);
    return new Map(
      decisions.flatMap(({ caseNumber, decisionId }) =>
        withdrawal.marker(null, decisionId) === null
          ? [[decisionId, caseNumber] as const]
          : [],
      ),
    );
  };

export const readLinkedDecisionNames =
  createReadLinkedDecisionNames(caseLawPublicReadDb);
