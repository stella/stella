import { Result, TaggedError } from "better-result";
import { type Column, type SQL, sql } from "drizzle-orm";

import type { UiLocale } from "@stll/locales";

import {
  caseLawDecisionAliases,
  caseLawWithdrawalStatus,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

import {
  decisionReferencesIn,
  WithdrawnCopyProjection,
} from "./withdrawn-copy-projection";
import labels from "./withdrawn-decision-labels.gen.json";

labels satisfies Record<UiLocale, string>;
const markers: ReadonlySet<string> = new Set(Object.values(labels));

/** Whether a text is what stands in for withdrawn words, in any language. */
export const isWithdrawnMarker = (text: string | null): boolean =>
  text !== null && markers.has(text);

export class CaseLawWithdrawalReadError extends TaggedError(
  "CaseLawWithdrawalReadError",
)<{ message: string; cause: unknown }> {}

type ReadWithdrawnCopiesOptions = {
  values: unknown;
  decisionIds?: readonly string[];
  locale?: UiLocale;
  caseLawDb?: CaseLawPublicReadDb | undefined;
};

const withdrawnIdSql = (id: Column | SQL) =>
  sql`(SELECT true FROM ${caseLawWithdrawalStatus}
    WHERE ${caseLawWithdrawalStatus.decisionId} = ${id} LIMIT 1)`;

/**
 * Whether the saved id, or the decision it was retired into, is withdrawn.
 * Scalar subqueries keep each id a key lookup into the status view.
 */
export const withdrawnReferenceSql = (id: Column | SQL) =>
  sql<boolean>`coalesce(${withdrawnIdSql(id)},
    (SELECT ${withdrawnIdSql(caseLawDecisionAliases.canonicalDecisionId)}
      FROM ${caseLawDecisionAliases}
      WHERE ${caseLawDecisionAliases.retiredDecisionId} = ${id}), false)`;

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
    return Result.ok(new WithdrawnCopyProjection([], labels[locale]));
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
          .where(withdrawnReferenceSql(savedId))
          .limit(ids.length),
      );
      return new WithdrawnCopyProjection(
        rows.map(({ decisionId }) => decisionId),
        labels[locale],
      );
    },
    catch: (cause) =>
      new CaseLawWithdrawalReadError({
        message: "Reading decision withdrawal status failed",
        cause,
      }),
  });
};
