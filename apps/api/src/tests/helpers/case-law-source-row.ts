/**
 * A `case_law_sources` row as the pipeline reads one.
 *
 * The pipeline takes a whole row, so every test that drives it has to supply
 * one, and a hand-written literal per test means the next column lands in as
 * many places as there are tests. Built here instead: the column set lives in
 * one place, and `satisfies` binds the literal to the schema, so a column
 * added, renamed or retyped fails to compile here rather than drifting.
 */

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import type { caseLawSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";

type CaseLawSourceRow = typeof caseLawSources.$inferSelect;

const FIXED_TIMESTAMP = new Date("2026-01-01T00:00:00.000Z");

/** Fresh per call: the id is generated, so it cannot be a shared constant. */
const defaultCaseLawSourceRow = () =>
  ({
    id: createSafeId<"caseLawSource">(),
    adapterKey: ADAPTER_KEYS.CZ_NS,
    name: "Test source",
    enabled: true,
    syncCursor: "cursor-1",
    lastSyncAt: null,
    lastCompleteListingAt: null,
    importSnapshotDate: null,
    decisionIdentifierBackfillVersion: null,
    observationOrder: 0n,
    checkpointObservationOrder: 0n,
    removalCheckpoint: null,
    arrivalsRemovedIn: null,
    ingestionLeaseToken: null,
    ingestionLeaseExpiresAt: null,
    ingestionLeaseReconciliation: null,
    ingestionLeasePurpose: "ingestion",
    decisionMergeEpoch: 0n,
    redistributionEpoch: 1,
    redistributionMirroredEpoch: 0,
    config: {},
    reconciliationAttempts: null,
    descriptor: null,
    reportedTotal: null,
    reportedTotalAsOf: null,
    reportedTotalOrigin: null,
    reportedTotalReadAt: null,
    reportedTotalUnreadableSince: null,
    reportedTotalErrorTag: null,
    storedTotal: null,
    storedTotalAsOf: null,
    storedTotalAttemptedAt: null,
    storedTotalNextRefreshAt: null,
    storedTotalHeldSince: null,
    storedTotalWarnedSlot: null,
    storedTotalLastOutcome: null,
    storedTotalLastOutcomeSince: null,
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
  }) satisfies CaseLawSourceRow;

export const caseLawSourceRow = (
  overrides: Partial<CaseLawSourceRow> = {},
): CaseLawSourceRow => ({ ...defaultCaseLawSourceRow(), ...overrides });
