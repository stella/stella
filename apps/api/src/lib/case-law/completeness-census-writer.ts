import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { CensusListingIdentity } from "@stll/case-law-ingestion-core/ingestion-types";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { pushEach } from "@stll/collections";
import { chunk } from "@stll/concurrency/chunk";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawCompletenessCensus as census } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { censusListingEvidenceKey } from "@/api/lib/case-law/census-listing-identity";
import type { censusScope } from "@/api/lib/case-law/completeness-census";
import { censusCapabilityFor } from "@/api/lib/case-law/completeness-census-capabilities";
import {
  measureCensusCounts,
  type SourceCensus,
} from "@/api/lib/case-law/completeness-census-contract";
import { publicationRangeLabel } from "@/api/lib/case-law/publication-ranges";
import {
  CENSUS_IDENTITY_BATCH_SIZE,
  readStoredListingIdentities,
} from "@/api/lib/case-law/stored-listing-identities";
import { lockCaseLawSourceIngestionLease } from "@/api/lib/db/aggregate-lock";
import {
  createUnrecognizedSourceReporter,
  SOURCE_REPORT_FEATURE,
} from "@/api/lib/legal-search/source-registry-membership";

type CensusIdentityMatch = Awaited<
  ReturnType<typeof readStoredListingIdentities>
>[number];

/**
 * A stored decision answers for one listed entry. Document entries claim theirs
 * across the whole listing first, so a case-number entry in another batch can
 * never count a row the listing already names by document id.
 *
 * An entry whose own build showed it excluded is accounted for by its retired
 * row, once: the publisher lists it and counts it, and there is no decision
 * or text to hold for it.
 */
const countCensusMatches = (matches: readonly CensusIdentityMatch[]) => {
  const claimed = new Set(
    matches.flatMap(({ kind, decisions }) =>
      kind === "document" ? decisions.map(({ id }) => id) : [],
    ),
  );
  let storedCount = 0;
  let textCount = 0;
  for (const { kind, decisions, excluded } of matches) {
    const counted = countedDecisions({ kind, decisions, claimed });
    if (counted.length === 0) {
      if (excluded) {
        storedCount += 1;
        textCount += 1;
      }
      continue;
    }
    storedCount += 1;
    if (counted.some(({ withText }) => withText)) {
      textCount += 1;
    }
  }
  return { storedCount, textCount };
};

const countedDecisions = ({
  kind,
  decisions,
  claimed,
}: Pick<CensusIdentityMatch, "kind" | "decisions"> & {
  claimed: ReadonlySet<string>;
}) => {
  switch (kind) {
    case "document":
      return decisions;
    case "case-number":
      return decisions.filter(({ id }) => !claimed.has(id));
    default:
      kind satisfies never;
      return panic("Unhandled listing identity type");
  }
};

type RecordCensusOptions = {
  sourceId: SafeId<"caseLawSource">;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  adapterKey: string;
  slice: string;
  scope: ReturnType<typeof censusScope>;
  identities: readonly CensusListingIdentity[];
  publisherCount: number | undefined;
  observedAt: Date;
};

/**
 * Writes that commit with the observation. `admit` runs first in the write
 * transaction, under the lease; when it refuses, nothing is written.
 */
export type CensusSettlement = {
  admit?: ((tx: Transaction) => Promise<boolean>) | undefined;
  write: (tx: Transaction) => Promise<void>;
};

export type CensusOutcome = "recorded" | "refused" | "lease-lost";

/** Read identities without blocking renewal, then fence the observation write. */
export const recordCompletenessCensus = async (
  scopedDb: ScopedDb,
  options: RecordCensusOptions,
  writeDb: ScopedDb = scopedDb,
  settle?: CensusSettlement,
): Promise<CensusOutcome> => {
  const capability = censusCapabilityFor(options.adapterKey);
  if (capability === undefined) {
    createUnrecognizedSourceReporter(SOURCE_REPORT_FEATURE.completenessCensus)(
      options.adapterKey,
    );
    if (settle === undefined) {
      return "recorded";
    }
    return await writeDb(async (tx): Promise<CensusOutcome> => {
      if (settle.admit !== undefined && !(await settle.admit(tx))) {
        return "refused";
      }
      await settle.write(tx);
      return "recorded";
    });
  }
  const sliceDate = publicationRangeLabel(options.slice);
  const yearToken = /^\d{4}/u.exec(sliceDate)?.at(0);
  if (capability.type !== "none-exposed" && yearToken === undefined) {
    panic(`Census slice lacks a year: ${options.adapterKey}/${options.slice}`);
  }
  const year = parseIntegerToken(yearToken ?? "0", { min: 0, max: 9999 });
  if (Result.isError(year)) {
    panic(`Census slice has an invalid year: ${options.slice}`);
  }
  const observation = await scopedDb(async (tx) => {
    const identitiesByKey = new Map<string, CensusListingIdentity>();
    let unidentifiable = 0;
    for (const identity of options.identities) {
      const key = censusListingEvidenceKey(identity);
      if (key === null) {
        unidentifiable += 1;
      } else {
        identitiesByKey.set(key, identity);
      }
    }
    const canonical = new Map<string, CensusIdentityMatch>();
    for (const batch of chunk(
      [...identitiesByKey.values()],
      CENSUS_IDENTITY_BATCH_SIZE,
    )) {
      const rows = await readStoredListingIdentities({
        tx,
        sourceId: options.sourceId,
        identities: batch,
      });
      for (const row of rows) {
        const previous = canonical.get(row.key);
        if (previous === undefined) {
          canonical.set(row.key, row);
        } else {
          pushEach(previous.decisions, row.decisions);
          previous.excluded ||= row.excluded;
        }
      }
    }
    const matches = [...canonical.values()];
    const measured = measureCensusCounts({
      listed: matches.length + unidentifiable,
      publisherCount: options.publisherCount,
    });
    let outcome: SourceCensus["outcome"] = measured.outcome;
    if (capability.type === "none-exposed") {
      outcome = capability.type;
    } else if (matches.some(({ evidence }) => evidence === "unmeasured")) {
      outcome = "identity-unproven";
    }
    const publisherCount =
      outcome === "none-exposed" ? null : measured.publisherCount;
    const { storedCount, textCount } = countCensusMatches(matches);
    return {
      sourceId: options.sourceId,
      slice: options.slice,
      year: year.value === 0 ? null : year.value,
      outcome,
      scopeExtent:
        capability.type === "none-exposed"
          ? "partial-publisher"
          : capability.scopeStatus,
      publisherCount,
      publisherStatedCount: measured.publisherStatedCount,
      enumeratedCount: measured.enumeratedCount,
      storedCount,
      textCount,
      observedAt: options.observedAt,
      scopeFirst: options.scope.first,
      scopeLast: options.scope.last,
      expectedSlices: options.scope.expectedSlices,
      evidenceRef: capability.evidenceRef,
    } as const satisfies typeof census.$inferInsert;
  });
  return await writeDb(async (tx): Promise<CensusOutcome> => {
    if (
      !(await lockCaseLawSourceIngestionLease({
        tx,
        sourceId: options.sourceId,
        leaseToken: options.leaseToken,
      }))
    ) {
      return "lease-lost";
    }
    if (settle?.admit !== undefined && !(await settle.admit(tx))) {
      return "refused";
    }
    // audit: skip - Public corpus observation under the ingestion lease; no tenant actor.
    await tx
      .insert(census)
      .values(observation)
      .onConflictDoUpdate({
        target: [census.sourceId, census.slice],
        set: observation,
        // An older observation never replaces a newer one; both sides are
        // the stored column type, so no JavaScript Date precision is involved.
        setWhere: sql`${census.observedAt} <= excluded.observed_at`,
      });
    await settle?.write(tx);
    return "recorded";
  });
};
