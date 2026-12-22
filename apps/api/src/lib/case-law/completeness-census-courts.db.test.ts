import { panic } from "better-result";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { CensusListingIdentity } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  LISTING_EXCLUSION_EVIDENCE,
  LISTING_EXCLUSION_REASON,
  listingExclusionErrorTag,
  listingIdentityKey,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawDecisions,
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { observedCensusCourt } from "@/api/lib/case-law/census-listing-identity";
import { readCompletenessCensusQuery } from "@/api/lib/case-law/completeness-census";
import { publisherCensusOf } from "@/api/lib/case-law/completeness-census-contract";
import { recordCompletenessCensus } from "@/api/lib/case-law/completeness-census-writer";
import {
  CENSUS_IDENTITY_BATCH_SIZE,
  readStoredListingIdentities,
} from "@/api/lib/case-law/stored-listing-identities";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// Leases are checked against the database clock, so a held one expires far ahead of it.
const LEASE_EXPIRES_AT = new Date("2100-01-01T00:00:00Z");

test("court evidence distinguishes equal dockets and leaves unknown court observations unmeasured", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  const sourceId = createSafeId<"caseLawSource">();
  const leaseToken = createSafeId<"caseLawSourceIngestionLease">();
  const scope = { first: "2026", last: "2026", expectedSlices: 1 };
  const scopedDb = transactionScopedDb(db);
  try {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `census-court-${sourceId}`,
      name: "Court census fixture",
      ingestionLeaseToken: leaseToken,
      ingestionLeaseExpiresAt: LEASE_EXPIRES_AT,
    });
    await db.insert(caseLawDecisions).values({
      sourceId,
      sourceDocumentId: "held-at-a",
      caseNumber: "12 C 3/2026",
      court: "Okresní soud A",
      language: "cs",
      country: "CZE",
      fulltext: "Stored decision text",
    });
    expect(
      await rejectionOf(
        scopedDb(
          async (tx) =>
            await readStoredListingIdentities({
              tx,
              sourceId,
              identities: Array.from(
                { length: CENSUS_IDENTITY_BATCH_SIZE + 1 },
                (_, index) => ({
                  type: "document",
                  sourceDocumentId: `oversized-${index}`,
                }),
              ),
            }),
        ),
      ),
    ).toMatchObject({
      _tag: "Panic",
      message: "Census identity batch exceeds its bound",
    });
    const identity = {
      type: "case-number",
      caseNumber: "12 C 3/2026",
      language: "cs",
    } as const;
    const read = async () =>
      await db.transaction(async (tx) =>
        (
          await readCompletenessCensusQuery(
            asTestRaw<CaseLawPublicReadTransaction>(tx),
            [{ id: sourceId, scope }],
          )
        ).get(String(sourceId)),
      );
    const record = async (
      identities: readonly CensusListingIdentity[],
      offset: number,
    ) => {
      await recordCompletenessCensus(scopedDb, {
        sourceId,
        leaseToken,
        adapterKey: "cz-regional",
        slice: "2026",
        scope,
        identities,
        publisherCount: undefined,
        observedAt: new Date(Date.UTC(2026, 9, 19, 12, 0, 0, offset)),
      });
    };
    await record(
      [
        {
          ...identity,
          censusCourtEvidence: observedCensusCourt("Okresní soud A"),
        },
        {
          ...identity,
          censusCourtEvidence: observedCensusCourt("Okresní soud B"),
        },
      ],
      0,
    );
    expect(await read()).toMatchObject({
      verdict: "incomplete",
      publisher: 2,
      stored: 1,
      withText: 1,
    });

    await record(
      [{ ...identity, censusCourtEvidence: { type: "unknown" } }],
      1,
    );
    const unknown = await read();
    expect(unknown).toMatchObject({
      verdict: "unmeasured",
      outcome: "identity-unproven",
      publisher: 1,
      stored: 0,
      shortSlices: 0,
    });
    expect(
      unknown === undefined ? undefined : publisherCensusOf(unknown).type,
    ).toBe("unknown");

    await record(
      [
        {
          ...identity,
          censusCourtEvidence: observedCensusCourt(" Okresní  soud A "),
        },
        {
          ...identity,
          censusCourtEvidence: observedCensusCourt("Okresní\u00a0soud A"),
        },
        {
          ...identity,
          censusCourtEvidence: observedCensusCourt("Okresni\u0301 soud A"),
        },
      ],
      2,
    );
    expect(await read()).toMatchObject({
      verdict: "complete",
      publisher: 1,
      stored: 1,
    });
  } finally {
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    await client.close();
  }
});

test("a listed record its build retired as excluded is accounted for once, and a quarantined decision is not", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  const sourceId = createSafeId<"caseLawSource">();
  const leaseToken = createSafeId<"caseLawSourceIngestionLease">();
  const scope = { first: "2026", last: "2026", expectedSlices: 1 };
  const scopedDb = transactionScopedDb(db);
  const document = (sourceDocumentId: string) =>
    ({ type: "document", sourceDocumentId }) as const;
  const retired = (sourceDocumentId: string, lastError: string) => ({
    sourceId,
    slice: "2026",
    identityKey:
      listingIdentityKey(document(sourceDocumentId)) ??
      panic("A document keys on its publisher id"),
    payload: { sourceDocumentId },
    status: RECONCILIATION_ITEM_STATUS.TERMINAL,
    lastError,
  });
  const excludedTag = listingExclusionErrorTag({
    reason: LISTING_EXCLUSION_REASON.NON_COURT_LISTING,
    evidence: LISTING_EXCLUSION_EVIDENCE.COURT_CODE_NONE,
  });
  try {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `census-excluded-${sourceId}`,
      name: "Excluded record census fixture",
      ingestionLeaseToken: leaseToken,
      ingestionLeaseExpiresAt: LEASE_EXPIRES_AT,
    });
    await db.insert(caseLawDecisions).values(
      ["held", "held-and-excluded"].map((sourceDocumentId) => ({
        sourceId,
        sourceDocumentId,
        caseNumber: sourceDocumentId,
        court: "Okresní soud A",
        language: "cs",
        country: "CZE",
        fulltext: sourceDocumentId === "held" ? "Stored decision text" : null,
      })),
    );
    await db
      .insert(caseLawReconciliationItems)
      .values([
        retired("excluded", excludedTag),
        retired("held-and-excluded", excludedTag),
        retired("quarantined", "unkeyable:court_code_unknown:ZZZZ"),
      ]);
    const record = async (
      sourceDocumentIds: readonly string[],
      offset: number,
    ) => {
      await recordCompletenessCensus(scopedDb, {
        sourceId,
        leaseToken,
        adapterKey: "cz-regional",
        slice: "2026",
        scope,
        identities: sourceDocumentIds.map(document),
        publisherCount: sourceDocumentIds.length,
        observedAt: new Date(Date.UTC(2026, 9, 19, 12, 0, 0, offset)),
      });
      return await db.transaction(async (tx) =>
        (
          await readCompletenessCensusQuery(
            asTestRaw<CaseLawPublicReadTransaction>(tx),
            [{ id: sourceId, scope }],
          )
        ).get(String(sourceId)),
      );
    };

    // The excluded record is listed and counted by the publisher, and its
    // retired row accounts for it; one also stored is still counted once.
    expect(
      await record(["held", "excluded", "held-and-excluded"], 0),
    ).toMatchObject({
      verdict: "complete",
      publisher: 3,
      stored: 3,
      withText: 3,
      shortSlices: 0,
    });
    // A decision retired for any other reason is still missing.
    expect(await record(["held", "excluded", "quarantined"], 1)).toMatchObject({
      verdict: "incomplete",
      publisher: 3,
      stored: 2,
      withText: 2,
      shortSlices: 1,
    });
  } finally {
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    await client.close();
  }
});
