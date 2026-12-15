import { Result, TaggedError } from "better-result";
import { inArray } from "drizzle-orm";

import type { UiLocale } from "@stll/locales";

import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  decisionIdOf,
  readPublishedResolvedIds,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

import { caseLawWithdrawalStatus } from "../../db/schema/case-law-withdrawal-status";
import {
  decisionReferencesIn,
  WithdrawnCopyProjection,
} from "./withdrawn-copy-projection";
import labels from "./withdrawn-decision-labels.gen.json";

labels satisfies Record<UiLocale, string>;

export class CaseLawWithdrawalReadError extends TaggedError(
  "CaseLawWithdrawalReadError",
)<{ message: string; cause: unknown }> {}

type ReadWithdrawnCopiesOptions = {
  values: unknown;
  decisionIds?: readonly string[];
  locale?: UiLocale;
  caseLawDb?: CaseLawPublicReadDb | undefined;
};

const readWithdrawalStatus = async (
  tx: CaseLawPublicReadTransaction,
  ids: readonly SafeId<"caseLawDecision">[],
): Promise<SafeId<"caseLawDecision">[]> =>
  ids.length === 0
    ? []
    : (
        await tx
          .select({ decisionId: caseLawWithdrawalStatus.decisionId })
          .from(caseLawWithdrawalStatus)
          .where(inArray(caseLawWithdrawalStatus.decisionId, [...ids]))
          .limit(ids.length)
      ).map(({ decisionId }) => decisionId);

/**
 * Withdrawal is read on the decision an id resolves to (`resolveDecisionIds`).
 * A copy made through an absorbed row holds the text of the decision the
 * row's record names, so it is withdrawn whenever that decision is listed:
 * withdrawn, redacted, or removed (its tombstone keeps the id listed after
 * the row is gone). The resolver follows the record without reading the
 * named row, so this holds when that row is unpublished or deleted. The
 * row's own listing counts as well, except while the named decision is
 * published: a supplement's text is taken back because it moved into its
 * judgment, and stays shown there.
 */
const readWithdrawnIds = async (
  tx: CaseLawPublicReadTransaction,
  ids: readonly SafeId<"caseLawDecision">[],
): Promise<SafeId<"caseLawDecision">[]> => {
  const resolutions = [...(await resolveDecisionIds(tx, ids)).values()];
  const followed = resolutions.flatMap(({ hop, decisionId }) =>
    hop === null ? [] : [decisionId],
  );
  const listed = new Set<string>(
    await readWithdrawalStatus(tx, [
      ...new Set(
        resolutions.flatMap(({ requestedId, decisionId }) => [
          requestedId,
          decisionIdOf(decisionId),
        ]),
      ),
    ]),
  );
  const publishedTargets = await readPublishedResolvedIds(tx, followed);
  return resolutions
    .filter(
      ({ requestedId, decisionId, hop }) =>
        listed.has(decisionIdOf(decisionId)) ||
        (hop !== null &&
          listed.has(requestedId) &&
          !publishedTargets.has(decisionId)),
    )
    .map(({ requestedId }) => requestedId);
};

/**
 * One bounded lookup, independent of tenant storage and publication filters.
 * An absorbed row follows the decision it went into (see above).
 */
export const readWithdrawnCopies = async ({
  values,
  decisionIds = [],
  locale = "en",
  caseLawDb = caseLawPublicReadDb,
}: ReadWithdrawnCopiesOptions) => {
  const references = decisionReferencesIn(values);
  for (const id of decisionIds) {
    references.add(id.toLowerCase());
  }
  const ids = [...references].map(brandPersistedCaseLawDecisionId);
  if (ids.length === 0) {
    return Result.ok(new WithdrawnCopyProjection([], labels[locale]));
  }
  return await Result.tryPromise({
    try: async () => {
      const withdrawn = await caseLawDb(
        async (tx) => await readWithdrawnIds(tx, ids),
      );
      return new WithdrawnCopyProjection(withdrawn, labels[locale]);
    },
    catch: (cause) =>
      new CaseLawWithdrawalReadError({
        message: "Reading decision withdrawal status failed",
        cause,
      }),
  });
};
