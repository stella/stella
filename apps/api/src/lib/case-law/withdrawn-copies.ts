import { Result, TaggedError } from "better-result";
import { type Column, isNotNull, type SQL, sql } from "drizzle-orm";

import type { UiLocale } from "@stll/locales";

import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

import { caseLawWithdrawalStatus } from "../../db/schema/case-law-withdrawal-status";
import { canonicalDecisionIdSql } from "./decision-alias";
import {
  decisionReferencesIn,
  WITHDRAWAL_STATUS_UNREAD,
  WithdrawnCopyProjection,
} from "./withdrawn-copy-projection";
import labels from "./withdrawn-decision-labels.gen.json";

labels satisfies Record<
  "textUnavailable" | "withdrawn",
  Record<UiLocale, string>
>;
const markers: ReadonlySet<string> = new Set(Object.values(labels.withdrawn));
const unavailableMarkers: ReadonlySet<string> = new Set(
  Object.values(labels.textUnavailable),
);

/** Whether a text is what stands in for withdrawn words, in any language. */
export const isWithdrawnMarker = (text: string | null): boolean =>
  text !== null && markers.has(text);

/**
 * Whether a text is what stands in for words whose status could not be read,
 * in any language. The stored words are still there, so a write that carries
 * this text back would lose them.
 */
export const isUnavailableTextMarker = (text: string): boolean =>
  unavailableMarkers.has(text);

/** Hides every copy of a decision: what a failed status read allows. */
export const unreadWithdrawalStatus = (locale: UiLocale) =>
  new WithdrawnCopyProjection(
    WITHDRAWAL_STATUS_UNREAD,
    labels.textUnavailable[locale],
  );

export class CaseLawWithdrawalReadError extends TaggedError(
  "CaseLawWithdrawalReadError",
)<{ message: string; cause: unknown }> {}

type ReadWithdrawnCopiesOptions = {
  values: unknown;
  decisionIds?: readonly string[];
  locale?: UiLocale;
  caseLawDb?: CaseLawPublicReadDb | undefined;
};

/**
 * Keep the saved id as the lookup key, including for a removed copy. A scalar
 * subquery rather than `EXISTS`, so each id stays a lookup by key.
 */
export const withdrawnReferenceSql = (
  tx: CaseLawPublicReadTransaction,
  id: Column | SQL,
) =>
  isNotNull(
    tx
      .select({ id: caseLawWithdrawalStatus.decisionId })
      .from(caseLawWithdrawalStatus)
      .where(
        sql`${caseLawWithdrawalStatus.decisionId} IN (${id}, ${canonicalDecisionIdSql(id)})`,
      )
      .limit(1),
  );

/** One bounded lookup, independent of tenant storage and publication filters. */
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
    return Result.ok(new WithdrawnCopyProjection([], labels.withdrawn[locale]));
  }
  return await Result.tryPromise({
    try: async () => {
      const savedId = sql<SafeId<"caseLawDecision">>`saved.id`;
      const rows = await caseLawDb((tx) =>
        tx
          .select({ decisionId: savedId })
          .from(
            sql`unnest(string_to_array(${ids.join(",")}, ',')::uuid[]) AS saved(id)`,
          )
          .where(withdrawnReferenceSql(tx, savedId))
          .limit(ids.length),
      );
      return new WithdrawnCopyProjection(
        rows.map(({ decisionId }) => decisionId),
        labels.withdrawn[locale],
      );
    },
    catch: (cause) =>
      new CaseLawWithdrawalReadError({
        message: "Reading decision withdrawal status failed",
        cause,
      }),
  });
};
