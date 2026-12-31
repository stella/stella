import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import {
  LISTING_EXCLUSION_EVIDENCE,
  LISTING_EXCLUSION_REASON,
  listingExclusionErrorTag,
  listingIdentityKey,
  unkeyableErrorTag,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { assertProperty } from "@stll/property-testing";
import { DAY_IN_MS } from "@stll/time";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
  relations,
  systemAuditRuns,
} from "@/api/db/schema";
import { atFindokAdapter } from "@/api/handlers/case-law/ingestion/adapters/at-findok";
import { euEcjAdapter } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import {
  countReconciliationItems,
  countTerminalReconciliationItemsBySlice,
  countTrackedReconciliationItems,
  deferParkedSliceRetries,
  listReconciliationItems,
  owedReconciliationBatches,
  parkReconciliationItem,
  parkReconciliationPage,
  pruneUnlistedReconciliationItems,
  RECONCILIATION_PART_RETRY,
  RECONCILIATION_RETRY_DELAYS_MS,
  recordReconciliationCanaryProofTx,
  refreshTrackedReconciliationItems,
  resetTerminalReconciliationItems,
  resolveReconciliationItem,
  resolveReconciliationItems,
  retireReconciliationItem,
  type RetireReconciliationItemInput,
  retireReconciliationItems,
  selectDueReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

import {
  fingerprintReconciliationPayload,
  RECONCILIATION_REVISION_PREFIX,
} from "./reconciliation-payload";

// Real columns verify durable capped retries, identity convergence, explicit
// terminal dispositions, lease fencing and listing-revision compare-and-set.

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

const { createTestPglite } = await import("@/api/tests/pglite-test-db");

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const scopedDb: ScopedDb = async (callback) =>
  await db.transaction(async (tx) => await callback(testTransaction(tx)));
const LEASE_TOKEN = createSafeId<"caseLawSourceIngestionLease">();
const NON_COURT_TAG = listingExclusionErrorTag({
  reason: LISTING_EXCLUSION_REASON.NON_COURT_LISTING,
  evidence: LISTING_EXCLUSION_EVIDENCE.COURT_CODE_NONE,
});

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);

afterAll(async () => {
  await client.close();
});

const seedSource = async (): Promise<SafeId<"caseLawSource">> => {
  const id = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id,
    adapterKey: `reconciliation-${id}`,
    name: "store fixture",
    ingestionLeaseToken: LEASE_TOKEN,
    ingestionLeaseExpiresAt: new Date("2100-01-01T00:00:00Z"),
  });
  return id;
};

/** A key exactly as the loop writes it, from a real publisher document id. */
const DOCUMENT_KEY =
  listingIdentityKey({
    type: "document",
    sourceDocumentId: "2f0a1d6c-9c7f-4a58-bd4a-6c1e0f7a1b23",
  }) ?? "";

const DOCKET_KEY =
  listingIdentityKey({
    type: "case-number",
    caseNumber: "11 C 153/2025",
    language: "cs",
  }) ?? "";

const PAYLOAD = {
  jednaciCislo: "11 C 153/2025-38",
  soud: "Krajský soud v Brně",
  odkaz:
    "https://rozhodnuti.justice.cz/api/finaldoc/2f0a1d6c-9c7f-4a58-bd4a-6c1e0f7a1b23",
};

test("deferring parked retries records only the affected rows in the system audit", async () => {
  const sourceId = await seedSource();
  await parkReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    sourceId,
    leaseToken: LEASE_TOKEN,
    identityKey: DOCUMENT_KEY,
    slice: SLICE,
    payload: PAYLOAD,
    errorTag: "publisher-miss",
    now: new Date("2026-10-02T12:00:00Z"),
  });
  const retryAt = new Date("2026-10-04T12:00:00Z");
  const deferral = { sourceId, leaseToken: LEASE_TOKEN, slice: SLICE, retryAt };
  await deferParkedSliceRetries(scopedDb, deferral);
  await deferParkedSliceRetries(scopedDb, deferral);
  expect(
    await db
      .select({ nextAttemptAt: caseLawReconciliationItems.nextAttemptAt })
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
  ).toEqual([{ nextAttemptAt: retryAt }]);
  expect(
    await db
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(
        eq(systemAuditRuns.actor, "system:case-law-parked-retry-deferral"),
      ),
  ).toEqual([{ counts: { deferredItems: 1 } }]);
});

test("lost source ownership supersedes every reconciliation mutation without changing tracked input", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  await retireReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    sourceId,
    leaseToken: LEASE_TOKEN,
    identityKey: DOCUMENT_KEY,
    slice: SLICE,
    payload: PAYLOAD,
    errorTag: "unkeyable",
    now,
  });
  const before = await db
    .select()
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));
  await db
    .update(caseLawSources)
    .set({ ingestionLeaseToken: createSafeId<"caseLawSourceIngestionLease">() })
    .where(eq(caseLawSources.id, sourceId));
  expect(
    await parkReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey: DOCUMENT_KEY,
      slice: SLICE,
      payload: PAYLOAD,
      errorTag: "publisher-miss",
      now,
    }),
  ).toEqual({ outcome: "lease-lost" });
  expect(
    await retireReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey: DOCUMENT_KEY,
      slice: SLICE,
      payload: PAYLOAD,
      errorTag: "unkeyable",
      now,
    }),
  ).toEqual({ outcome: "superseded" });
  expect(
    await resolveReconciliationItem(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey: DOCUMENT_KEY,
      payload: PAYLOAD,
    }),
  ).toEqual({ outcome: "superseded" });
  expect(
    await refreshTrackedReconciliationItems(scopedDb, {
      revisionOf: (payload) => payload,
      sourceId,
      leaseToken: LEASE_TOKEN,
      items: [
        {
          identityKey: DOCUMENT_KEY,
          slice: SLICE,
          payload: { corrected: true },
        },
      ],
      now,
      listingObservedAt: now,
    }),
  ).toEqual({ outcome: "superseded" });
  expect(
    await pruneUnlistedReconciliationItems(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      slice: SLICE,
      listedIdentityKeys: [],
      limit: 10,
      proofObservedAt: now,
    }),
  ).toEqual({ outcome: "superseded" });
  expect(
    await db
      .select()
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
  ).toEqual(before);
});

const SLICE = "2026-08-04";

const readRow = async (
  sourceId: SafeId<"caseLawSource">,
  identityKey: string,
) =>
  (
    await db
      .select()
      .from(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(caseLawReconciliationItems.identityKey, identityKey),
        ),
      )
      .limit(1)
  ).at(0);

test.each(Object.values(RECONCILIATION_ITEM_STATUS))(
  "authoritative pruning removes unlisted %s items before the limit and preserves other scopes",
  async (status) => {
    const sourceId = await seedSource();
    const otherSourceId = await seedSource();
    const now = new Date("2026-08-11T09:00:00.000Z");
    const common = {
      payload: PAYLOAD,
      status,
      attempts: 6,
      firstSeenAt: new Date(now.getTime() - DAY_IN_MS),
      nextAttemptAt: status === RECONCILIATION_ITEM_STATUS.PARKED ? now : null,
    };
    await db.insert(caseLawReconciliationItems).values([
      {
        ...common,
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId,
        slice: SLICE,
        identityKey: "document:listed",
      },
      {
        ...common,
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId,
        slice: SLICE,
        identityKey: "document:withdrawn-1",
      },
      {
        ...common,
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId,
        slice: SLICE,
        identityKey: "document:withdrawn-2",
      },
      {
        ...common,
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId,
        slice: "2026-08-05",
        identityKey: "document:other-slice",
      },
      {
        ...common,
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId: otherSourceId,
        slice: SLICE,
        identityKey: "document:withdrawn-1",
      },
    ]);
    const retained = await readRow(sourceId, "document:listed");
    const otherSlice = await readRow(sourceId, "document:other-slice");
    const otherSource = await readRow(otherSourceId, "document:withdrawn-1");
    const input = {
      sourceId,
      leaseToken: LEASE_TOKEN,
      slice: SLICE,
      listedIdentityKeys: ["document:listed"],
      limit: 1,
      proofObservedAt: now,
    };
    for (const removed of [1, 1, 0]) {
      expect(await pruneUnlistedReconciliationItems(scopedDb, input)).toEqual({
        outcome: "pruned",
        removed,
      });
    }
    expect(await readRow(sourceId, "document:withdrawn-1")).toBeUndefined();
    expect(await readRow(sourceId, "document:withdrawn-2")).toBeUndefined();
    expect(await readRow(sourceId, "document:listed")).toEqual(retained);
    expect(await readRow(sourceId, "document:other-slice")).toEqual(otherSlice);
    expect(await readRow(otherSourceId, "document:withdrawn-1")).toEqual(
      otherSource,
    );
    expect(
      await pruneUnlistedReconciliationItems(scopedDb, {
        ...input,
        listedIdentityKeys: [],
      }),
    ).toEqual({ outcome: "pruned", removed: 1 });
    expect(await readRow(sourceId, "document:listed")).toBeUndefined();
  },
);

test("page retry marks share the lease fence and keep a held row immediately due", async () => {
  const listingAudits = async () =>
    await db
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(
        eq(
          systemAuditRuns.actor,
          "system:case-law-reconciliation-listing-write",
        ),
      );
  const before = (await listingAudits()).length;
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  const input = {
    sourceId,
    revisionOf: (payload: unknown) => payload,
    revisionCompatibility: undefined,
    now,
    parts: [
      {
        identityKey: DOCUMENT_KEY,
        slice: SLICE,
        payload: PAYLOAD,
        retryKind: "pending-part",
      },
      {
        identityKey: DOCKET_KEY,
        slice: SLICE,
        payload: PAYLOAD,
        retryKind: "unsettled-part",
        waitingOnPartHold: "fixture-hold",
      },
    ],
  } as const;
  expect(
    await parkReconciliationPage(scopedDb, {
      ...input,
      leaseToken: createSafeId<"caseLawSourceIngestionLease">(),
    }),
  ).toBe(false);
  expect(await listingAudits()).toHaveLength(before);
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    parked: 0,
    owed: 0,
    terminal: 0,
  });
  expect(
    await parkReconciliationPage(scopedDb, {
      ...input,
      leaseToken: LEASE_TOKEN,
    }),
  ).toBe(true);
  const recorded = await listingAudits();
  expect(recorded).toHaveLength(before + 1);
  expect(recorded).toContainEqual({ counts: { writtenItems: 2 } });
  const [ordinary, held] = await Promise.all([
    readRow(sourceId, DOCUMENT_KEY),
    readRow(sourceId, DOCKET_KEY),
  ]);
  expect(ordinary?.attempts).toBe(1);
  expect(ordinary?.nextAttemptAt).toEqual(
    new Date(now.getTime() + RECONCILIATION_RETRY_DELAYS_MS[0]),
  );
  expect(held?.attempts).toBe(0);
  expect(held?.nextAttemptAt).toEqual(now);
  expect(held?.waitingOnPartHold).toBe("fixture-hold");
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    parked: 2,
    owed: 0,
    terminal: 0,
  });
});

test("repeated parks advance one row along the widening schedule", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");

  for (const [index, delayMs] of RECONCILIATION_RETRY_DELAYS_MS.entries()) {
    const parked = await parkReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      leaseToken: LEASE_TOKEN,
      sourceId,
      slice: SLICE,
      identityKey: DOCUMENT_KEY,
      payload: PAYLOAD,
      errorTag: "detail-unavailable",
      now,
    });

    expect(parked).toMatchObject({
      outcome: "recorded",
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: index + 1,
    });
    const row = await readRow(sourceId, DOCUMENT_KEY);
    expect(row?.nextAttemptAt?.getTime()).toBe(now.getTime() + delayMs);
  }

  // One row throughout: the unique identity is what makes a second listing of
  // the same decision continue its attempt instead of starting a parallel one.
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    parked: 1,
    owed: 0,
    terminal: 0,
  });
});

test("repeated unavailable documents stay parked past every retry boundary and recover", async () => {
  const sourceId = await seedSource();
  let now = new Date("2026-08-11T09:00:00.000Z");
  const lastDelay =
    RECONCILIATION_RETRY_DELAYS_MS.at(-1) ??
    panic("The retry schedule needs a capped delay");
  const attempts = RECONCILIATION_RETRY_DELAYS_MS.length * 4;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const parked = await parkReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      leaseToken: LEASE_TOKEN,
      sourceId,
      slice: SLICE,
      identityKey: DOCUMENT_KEY,
      payload: PAYLOAD,
      errorTag: attempt % 2 === 0 ? "AdapterFetchError" : "detail-unavailable",
      now,
    });
    expect(parked).toEqual({
      outcome: "recorded",
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: attempt,
    });
    const row = await readRow(sourceId, DOCUMENT_KEY);
    expect(row?.lastAttemptAt).toEqual(now);
    const due =
      row?.nextAttemptAt ?? panic("Unavailable documents need a durable retry");
    expect(due.getTime()).toBeGreaterThan(now.getTime());
    expect(due.getTime() - now.getTime()).toBeLessThanOrEqual(lastDelay);
    if (attempt >= RECONCILIATION_RETRY_DELAYS_MS.length) {
      expect(due.getTime() - now.getTime()).toBe(lastDelay);
    }
    expect(
      await selectDueReconciliationItems(scopedDb, {
        sourceId,
        now,
        limit: 10,
      }),
    ).toEqual([]);
    now = due;
    expect(
      (
        await selectDueReconciliationItems(scopedDb, {
          sourceId,
          now,
          limit: 10,
        })
      ).map(({ identityKey }) => identityKey),
    ).toEqual([DOCUMENT_KEY]);
  }
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    parked: 1,
    owed: 0,
    terminal: 0,
  });
  expect(
    await countTerminalReconciliationItemsBySlice(scopedDb, {
      sourceId,
      slices: [SLICE],
    }),
  ).toEqual(new Map());
  for (let replay = 0; replay < 2; replay += 1) {
    await resolveReconciliationItem(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey: DOCUMENT_KEY,
      payload: PAYLOAD,
    });
    expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
      parked: 0,
      owed: 0,
      terminal: 0,
    });
  }
});

test("a historical terminal row is unchanged by an incidental transient failure", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  const options = {
    revisionOf: (payload: unknown) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    now,
  };
  await retireReconciliationItem(scopedDb, {
    ...options,
    errorTag: "unkeyable",
  });
  await db
    .update(caseLawReconciliationItems)
    .set({ attempts: 6, lastError: "AdapterFetchError" })
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));
  const before = await readRow(sourceId, DOCUMENT_KEY);
  await parkReconciliationItem(scopedDb, {
    ...options,
    errorTag: "AdapterFetchError",
    now: new Date(now.getTime() + DAY_IN_MS),
  });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toEqual(before);
});

test("an item a retry can never key is retired without serving the schedule", async () => {
  const sourceId = await seedSource();
  await retireReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCKET_KEY,
    payload: PAYLOAD,
    errorTag: "unkeyable",
    now: new Date("2026-08-11T09:00:00.000Z"),
  });

  const row = await readRow(sourceId, DOCKET_KEY);
  expect(row?.status).toBe(RECONCILIATION_ITEM_STATUS.TERMINAL);
  expect(row?.attempts).toBe(1);
  await retireReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCKET_KEY,
    payload: PAYLOAD,
    errorTag: "unkeyable",
    now: new Date("2026-08-12T09:00:00.000Z"),
  });
  expect(await readRow(sourceId, DOCKET_KEY)).toEqual(row);
});

test("the due read hands out only what has come due, oldest first", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");

  await parkReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    errorTag: "detail-unavailable",
    now,
  });
  // A second item one step further along, so its next attempt is later.
  for (const attempt of [1, 2]) {
    expect(attempt).toBeGreaterThan(0);
    await parkReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      leaseToken: LEASE_TOKEN,
      sourceId,
      slice: SLICE,
      identityKey: DOCKET_KEY,
      payload: PAYLOAD,
      errorTag: "detail-unavailable",
      now,
    });
  }

  const firstDelayMs = RECONCILIATION_RETRY_DELAYS_MS[0];
  const beforeSecond = new Date(now.getTime() + firstDelayMs + 1000);
  expect(
    (
      await selectDueReconciliationItems(scopedDb, {
        sourceId,
        now: beforeSecond,
        limit: 10,
      })
    ).map(({ identityKey }) => identityKey),
  ).toEqual([DOCUMENT_KEY]);

  const afterBoth = new Date(
    now.getTime() + RECONCILIATION_RETRY_DELAYS_MS[1] + 1000,
  );
  expect(
    (
      await selectDueReconciliationItems(scopedDb, {
        sourceId,
        now: afterBoth,
        limit: 10,
      })
    ).map(({ identityKey }) => identityKey),
  ).toEqual([DOCUMENT_KEY, DOCKET_KEY]);
});

test("the item is forgotten once its decision is stored", async () => {
  const sourceId = await seedSource();
  await parkReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    errorTag: "detail-unavailable",
    now: new Date("2026-08-11T09:00:00.000Z"),
  });

  await resolveReconciliationItem(scopedDb, {
    leaseToken: LEASE_TOKEN,
    payload: PAYLOAD,
    sourceId,
    identityKey: DOCUMENT_KEY,
  });

  expect(await readRow(sourceId, DOCUMENT_KEY)).toBeUndefined();
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    parked: 0,
    owed: 0,
    terminal: 0,
  });
});

test("a reset puts retired items back into the hunt, due immediately", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  await retireReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    errorTag: "unkeyable",
    now,
  });

  expect(
    await resetTerminalReconciliationItems(scopedDb, {
      sourceId,
      now,
      limit: 10,
    }),
  ).toBe(1);

  const row = await readRow(sourceId, DOCUMENT_KEY);
  expect(row?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
  expect(row?.attempts).toBe(0);
  expect(
    (
      await selectDueReconciliationItems(scopedDb, {
        sourceId,
        now,
        limit: 10,
      })
    ).map(({ identityKey }) => identityKey),
  ).toEqual([DOCUMENT_KEY]);
});

test("an excluded listing is kept retired with its reason and payload, and replays", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  expect(
    await retireReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      leaseToken: LEASE_TOKEN,
      sourceId,
      slice: SLICE,
      identityKey: DOCUMENT_KEY,
      payload: PAYLOAD,
      errorTag: NON_COURT_TAG,
      now,
    }),
  ).toEqual({ outcome: "recorded" });

  const retired = await readRow(sourceId, DOCUMENT_KEY);
  expect(retired?.status).toBe(RECONCILIATION_ITEM_STATUS.TERMINAL);
  expect(retired?.lastError).toBe("non_court_listing:court_code_none");
  expect(retired?.payload).toEqual(PAYLOAD);
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    parked: 0,
    owed: 0,
    terminal: 1,
  });

  // A changed rule replays it through the same path as any retired item.
  expect(
    await resetTerminalReconciliationItems(scopedDb, {
      sourceId,
      now,
      limit: 10,
    }),
  ).toBe(1);
  expect((await readRow(sourceId, DOCUMENT_KEY))?.status).toBe(
    RECONCILIATION_ITEM_STATUS.PARKED,
  );
});

test("a page's items retire in one call: new, already retired, newer revision, repeated", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  const page = {
    revisionOf: (payload: unknown) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
  };
  const newerKey =
    listingIdentityKey({
      type: "document",
      sourceDocumentId: "7b4e2a90-1c3d-4e5f-8a6b-9c0d1e2f3a4b",
    }) ?? "";
  const excluded = {
    slice: SLICE,
    payload: PAYLOAD,
    errorTag: NON_COURT_TAG,
  };
  await retireReconciliationItem(scopedDb, {
    ...page,
    ...excluded,
    identityKey: DOCKET_KEY,
    now,
  });
  const alreadyRetired = await readRow(sourceId, DOCKET_KEY);
  await parkReconciliationItem(scopedDb, {
    ...page,
    slice: SLICE,
    identityKey: newerKey,
    payload: { ...PAYLOAD, jednaciCislo: "11 C 153/2025-40" },
    errorTag: "publisher-miss",
    now,
  });
  const newer = await readRow(sourceId, newerKey);

  expect(
    await retireReconciliationItems(scopedDb, {
      ...page,
      items: [
        { ...excluded, identityKey: DOCUMENT_KEY },
        { ...excluded, identityKey: DOCKET_KEY },
        { ...excluded, identityKey: newerKey },
        { ...excluded, identityKey: DOCUMENT_KEY },
      ],
      now: new Date(now.getTime() + DAY_IN_MS),
      listingObservedAt: new Date(now.getTime() + DAY_IN_MS),
    }),
  ).toEqual({ outcome: "recorded", superseded: [newerKey] });

  expect(await readRow(sourceId, DOCUMENT_KEY)).toMatchObject({
    status: RECONCILIATION_ITEM_STATUS.TERMINAL,
    attempts: 1,
    lastError: "non_court_listing:court_code_none",
    payload: PAYLOAD,
    nextAttemptAt: null,
  });
  expect(await readRow(sourceId, DOCKET_KEY)).toEqual(alreadyRetired);
  expect(await readRow(sourceId, newerKey)).toEqual(newer);
});

/**
 * A transaction in which another writer's row for `identityKey` appears
 * after the retire locked its rows and before its write: the insert lands
 * just ahead of the first statement that writes reconciliation items.
 */
const scopedDbWithRowInsertedAfterLock =
  (row: typeof caseLawReconciliationItems.$inferInsert): ScopedDb =>
  async (callback) =>
    await db.transaction(async (tx) => {
      const scoped = testTransaction(tx);
      let inserted = false;
      return await callback(
        new Proxy(scoped, {
          get: (target, property, receiver) => {
            if (property !== "execute" || inserted) {
              const value: unknown = Reflect.get(target, property, receiver);
              return value;
            }
            return async (query: SQL) => {
              if (
                new PgDialect()
                  .sqlToQuery(query)
                  .sql.includes('INSERT INTO "case_law_reconciliation_items"')
              ) {
                inserted = true;
                await target.insert(caseLawReconciliationItems).values(row);
              }
              return await target.execute(query);
            };
          },
        }),
      );
    });

test("a retire never overwrites a row another writer inserted after its lock", async () => {
  const now = new Date("2026-08-11T09:00:00.000Z");
  const retire = async (
    single: boolean,
  ): Promise<{
    outcome: unknown;
    row: Awaited<ReturnType<typeof readRow>>;
    competing: { id: SafeId<"caseLawReconciliationItem"> };
  }> => {
    const sourceId = await seedSource();
    const competing = {
      id: createSafeId<"caseLawReconciliationItem">(),
      sourceId,
      slice: SLICE,
      identityKey: DOCUMENT_KEY,
      payload: PAYLOAD,
      status: RECONCILIATION_ITEM_STATUS.OWED,
      attempts: 0,
      nextAttemptAt: now,
    };
    const racing = scopedDbWithRowInsertedAfterLock(competing);
    const page = {
      revisionOf: (payload: unknown) => payload,
      leaseToken: LEASE_TOKEN,
      sourceId,
      now,
    };
    const item = {
      slice: SLICE,
      identityKey: DOCUMENT_KEY,
      payload: PAYLOAD,
      errorTag: NON_COURT_TAG,
    };
    const outcome = single
      ? await retireReconciliationItem(racing, { ...page, ...item })
      : await retireReconciliationItems(racing, { ...page, items: [item] });
    return { outcome, row: await readRow(sourceId, DOCUMENT_KEY), competing };
  };

  const single = await retire(true);
  expect(single.outcome).toEqual({ outcome: "superseded" });
  expect(single.row).toMatchObject({
    id: single.competing.id,
    status: RECONCILIATION_ITEM_STATUS.OWED,
    lastError: null,
  });

  const paged = await retire(false);
  expect(paged.outcome).toEqual({
    outcome: "recorded",
    superseded: [DOCUMENT_KEY],
  });
  expect(paged.row).toMatchObject({
    id: paged.competing.id,
    status: RECONCILIATION_ITEM_STATUS.OWED,
    lastError: null,
  });
});

test("a page retired after its lease moved on writes nothing", async () => {
  const sourceId = await seedSource();
  await db
    .update(caseLawSources)
    .set({ ingestionLeaseToken: createSafeId<"caseLawSourceIngestionLease">() })
    .where(eq(caseLawSources.id, sourceId));
  expect(
    await retireReconciliationItems(scopedDb, {
      revisionOf: (payload) => payload,
      leaseToken: LEASE_TOKEN,
      sourceId,
      items: [
        {
          slice: SLICE,
          identityKey: DOCUMENT_KEY,
          payload: PAYLOAD,
          errorTag: NON_COURT_TAG,
        },
      ],
      now: new Date("2026-08-11T09:00:00.000Z"),
    }),
  ).toEqual({ outcome: "superseded" });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toBeUndefined();
});

test("a sliced reset leaves the other slices retired", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  const otherSlice = "2026-08-05";
  await retireReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    errorTag: "unkeyable",
    now,
  });
  await retireReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: otherSlice,
    identityKey: DOCKET_KEY,
    payload: PAYLOAD,
    errorTag: "unkeyable",
    now,
  });

  // The point of the narrowing: an operator who fixed one bad day re-hunts
  // that day, not every identity the adapter has ever retired.
  expect(
    await resetTerminalReconciliationItems(scopedDb, {
      sourceId,
      now,
      limit: 10,
      slice: SLICE,
    }),
  ).toBe(1);

  expect((await readRow(sourceId, DOCUMENT_KEY))?.status).toBe(
    RECONCILIATION_ITEM_STATUS.PARKED,
  );
  expect((await readRow(sourceId, DOCKET_KEY))?.status).toBe(
    RECONCILIATION_ITEM_STATUS.TERMINAL,
  );
});

test("the listing names what a source carries, in both states", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  await parkReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    errorTag: "detail-unavailable",
    now,
  });
  await retireReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCKET_KEY,
    payload: PAYLOAD,
    errorTag: "unkeyable",
    now,
  });

  const listed = await listReconciliationItems(scopedDb, {
    sourceId,
    limit: 10,
  });

  // Identity-key order, which is what the cursor pages on: the docket key
  // sorts before the document key.
  expect(
    listed.map(({ identityKey, status, slice, lastError }) => ({
      identityKey,
      status,
      slice,
      lastError,
    })),
  ).toEqual([
    {
      identityKey: DOCKET_KEY,
      status: RECONCILIATION_ITEM_STATUS.TERMINAL,
      slice: SLICE,
      lastError: "unkeyable",
    },
    {
      identityKey: DOCUMENT_KEY,
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      slice: SLICE,
      lastError: "detail-unavailable",
    },
  ]);
});

test("paging the listing reaches every item exactly once", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  for (const identityKey of [DOCKET_KEY, DOCUMENT_KEY]) {
    await parkReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      leaseToken: LEASE_TOKEN,
      sourceId,
      slice: SLICE,
      identityKey,
      payload: PAYLOAD,
      errorTag: "detail-unavailable",
      now,
    });
  }

  // The expectation comes from one unpaged read, not from sorting the keys
  // here: the database orders by the column's collation and this process would
  // order by UTF-16 code unit, and pinning the paged walk to the JS answer
  // would make the test assert a collation rather than the paging.
  const unpaged = (
    await listReconciliationItems(scopedDb, { sourceId, limit: 10 })
  ).map(({ identityKey }) => identityKey);
  expect(unpaged).toHaveLength(2);

  // One row per page, walked with the cursor the script prints. The property
  // that matters is the one a limit-only listing cannot give: every row is
  // reached, none twice, and the walk terminates.
  const walked: string[] = [];
  let after: string | undefined;
  for (let page = 0; page < unpaged.length + 2; page += 1) {
    const items = await listReconciliationItems(scopedDb, {
      sourceId,
      limit: 1,
      ...(after === undefined ? {} : { after }),
    });
    if (items.length === 0) {
      break;
    }
    expect(items).toHaveLength(1);
    walked.push(...items.map(({ identityKey }) => identityKey));
    after = items.at(-1)?.identityKey;
  }

  expect(walked).toEqual(unpaged);
});

test("the listing narrows to one slice", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-08-11T09:00:00.000Z");
  await parkReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    errorTag: "detail-unavailable",
    now,
  });
  await parkReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId,
    slice: "2026-08-05",
    identityKey: DOCKET_KEY,
    payload: PAYLOAD,
    errorTag: "detail-unavailable",
    now,
  });

  expect(
    (
      await listReconciliationItems(scopedDb, {
        sourceId,
        limit: 10,
        slice: SLICE,
      })
    ).map(({ identityKey }) => identityKey),
  ).toEqual([DOCUMENT_KEY]);
});

test("one source's items are invisible to another", async () => {
  const [first, second] = await Promise.all([seedSource(), seedSource()]);
  await parkReconciliationItem(scopedDb, {
    revisionOf: (payload) => payload,
    leaseToken: LEASE_TOKEN,
    sourceId: first,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: PAYLOAD,
    errorTag: "detail-unavailable",
    now: new Date("2026-08-11T09:00:00.000Z"),
  });

  expect(await countReconciliationItems(scopedDb, second)).toEqual({
    parked: 0,
    owed: 0,
    terminal: 0,
  });
});

const contentRevision = (payload: unknown) => {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("content" in payload)
  ) {
    throw new TypeError("Expected content in revision fixture");
  }
  return payload.content;
};

test("coordinates preserve retry state within a slice, and a publication slice move reopens it", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  const payload = { content: "decision", position: 1 };
  const options = {
    sourceId,
    leaseToken: LEASE_TOKEN,
    identityKey: DOCUMENT_KEY,
    slice: "0000pub:2026-09",
    payload,
    revisionOf: contentRevision,
    now,
    errorTag: "unkeyable" as const,
  };
  await retireReconciliationItem(scopedDb, options);
  const actor = "system:case-law-reconciliation-listing-write";
  const readListingAudit = async () =>
    await db
      .select({ actor: systemAuditRuns.actor, counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.actor, actor))
      .orderBy(systemAuditRuns.id);
  const auditBefore = await readListingAudit();
  const before =
    (await readRow(sourceId, DOCUMENT_KEY)) ??
    panic("Expected the retained coordinate fixture");
  const refreshOptions = {
    sourceId,
    leaseToken: LEASE_TOKEN,
    revisionOf: contentRevision,
    now,
    listingObservedAt: now,
    items: [
      {
        identityKey: DOCUMENT_KEY,
        slice: "0000pub:2026-09",
        payload: { content: "decision", position: 2 },
      },
    ],
  };
  const refresh = await refreshTrackedReconciliationItems(
    scopedDb,
    refreshOptions,
  );
  expect(refresh.outcome).toBe("refreshed");
  if (refresh.outcome === "refreshed") {
    expect(refresh.refreshedIdentityKeys.size).toBe(0);
  }
  expect(await readRow(sourceId, DOCUMENT_KEY)).toEqual({
    ...before,
    listingObservedAt: now,
    payload: { content: "decision", position: 2 },
  });
  const afterFirstRefresh = [
    ...auditBefore,
    { actor, counts: { writtenItems: 1 } },
  ] satisfies typeof auditBefore;
  expect(await readListingAudit()).toEqual(afterFirstRefresh);
  expect(
    await refreshTrackedReconciliationItems(scopedDb, refreshOptions),
  ).toEqual(refresh);
  expect(await readListingAudit()).toEqual(afterFirstRefresh);
  await refreshTrackedReconciliationItems(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    revisionOf: contentRevision,
    now,
    listingObservedAt: now,
    items: [
      {
        identityKey: DOCUMENT_KEY,
        slice: "0000pub:2026-09-01",
        payload: { content: "decision", position: 2 },
      },
    ],
  });
  const moved = await readRow(sourceId, DOCUMENT_KEY);
  expect(moved?.slice).toBe("0000pub:2026-09-01");
  expect(moved?.payload).toEqual({ content: "decision", position: 2 });
  expect(moved?.attempts).toBe(before.attempts);
  expect(moved).toEqual(
    expect.objectContaining({
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      nextAttemptAt: now,
      lastError: null,
      lastAttemptAt: null,
      revivalCount: before.revivalCount,
    }),
  );
  expect(await readListingAudit()).toEqual([
    ...afterFirstRefresh,
    { actor, counts: { writtenItems: 1 } },
  ]);
});

test("a double listing reopens only the winning slice move and a withdrawn owner can be recreated", async () => {
  const sourceId = await seedSource();
  const startedAt = new Date("2026-10-02T12:00:00Z");
  const later = new Date("2026-10-02T12:01:00Z");
  const peer = "0000pub:2026-09-first";
  const owner = "0000pub:2026-09-01";
  const payload = { content: "same decision", position: 1 };
  const lease = { sourceId, leaseToken: LEASE_TOKEN };
  const revision = { ...lease, revisionOf: contentRevision };
  const coordinate = { identityKey: DOCUMENT_KEY, payload };
  const list = async (slice: string, listingObservedAt: Date) =>
    await refreshTrackedReconciliationItems(scopedDb, {
      ...revision,
      now: listingObservedAt,
      listingObservedAt,
      items: [{ ...coordinate, slice }],
    });
  const retire = async (slice: string, now: Date) =>
    await retireReconciliationItem(scopedDb, {
      ...revision,
      ...coordinate,
      slice,
      now,
      errorTag: "unkeyable",
    });
  const withdraw = async (slice: string) =>
    await pruneUnlistedReconciliationItems(scopedDb, {
      ...lease,
      slice,
      listedIdentityKeys: [],
      limit: 1,
      proofObservedAt: later,
    });
  const version = async () =>
    (
      await db
        .select({ version: sql<string>`xmin::text` })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId))
        .limit(1)
    ).at(0)?.version;

  await retire(peer, startedAt);
  expect(await list(owner, startedAt)).toEqual(
    expect.objectContaining({
      outcome: "refreshed",
      refreshedIdentityKeys: new Set([DOCUMENT_KEY]),
    }),
  );
  expect(await readRow(sourceId, DOCUMENT_KEY)).toEqual(
    expect.objectContaining({
      slice: owner,
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      listingObservedAt: startedAt,
    }),
  );
  await retire(owner, startedAt);
  const owned = await readRow(sourceId, DOCUMENT_KEY);
  const ownedVersion = await version();
  expect(ownedVersion).toBeDefined();
  expect(await list(peer, later)).toEqual(
    expect.objectContaining({
      outcome: "refreshed",
      trackedIdentityKeys: new Set([DOCUMENT_KEY]),
      refreshedIdentityKeys: new Set(),
      accountedByOwnerIdentityKeys: new Set([DOCUMENT_KEY]),
    }),
  );
  expect(await list(owner, later)).toEqual(
    expect.objectContaining({
      outcome: "refreshed",
      refreshedIdentityKeys: new Set(),
    }),
  );
  expect(await readRow(sourceId, DOCUMENT_KEY)).toEqual(owned);
  expect(await version()).toBe(ownedVersion);

  expect(await withdraw(peer)).toEqual({ outcome: "pruned", removed: 0 });
  expect(await withdraw(owner)).toEqual({ outcome: "pruned", removed: 1 });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toBeUndefined();
  expect(await list(peer, later)).toEqual(
    expect.objectContaining({
      outcome: "refreshed",
      trackedIdentityKeys: new Set(),
    }),
  );
  await parkReconciliationItem(scopedDb, {
    ...revision,
    ...coordinate,
    slice: peer,
    now: later,
    listingObservedAt: later,
    errorTag: "detail-unavailable",
  });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toEqual(
    expect.objectContaining({
      slice: peer,
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      listingObservedAt: later,
    }),
  );
});

test("a locked revision mismatch refuses the entire refresh batch with a typed conflict", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  const lease = { sourceId, leaseToken: LEASE_TOKEN };
  const revision = { ...lease, revisionOf: contentRevision };
  const coordinates = [DOCUMENT_KEY, DOCKET_KEY].map((identityKey) => ({
    identityKey,
    slice: SLICE,
    payload: { content: "unchanged" },
  }));
  await Promise.all(
    coordinates.map(
      async (coordinate) =>
        await retireReconciliationItem(scopedDb, {
          ...revision,
          ...coordinate,
          now,
          errorTag: "unkeyable",
        }),
    ),
  );
  const mismatch: ScopedDb = async (work) =>
    await scopedDb(
      async (tx) =>
        await work(
          new Proxy(tx, {
            get(target, property, receiver) {
              if (property === "execute") {
                return async (query: Parameters<Transaction["execute"]>[0]) => {
                  await target
                    .update(caseLawReconciliationItems)
                    .set({ payloadHash: "f".repeat(64) })
                    .where(
                      and(
                        eq(caseLawReconciliationItems.sourceId, sourceId),
                        eq(
                          caseLawReconciliationItems.identityKey,
                          DOCUMENT_KEY,
                        ),
                      ),
                    );
                  return await target.execute(query);
                };
              }
              const value: unknown = Reflect.get(target, property, receiver);
              return value;
            },
          }),
        ),
    );
  const result = await refreshTrackedReconciliationItems(mismatch, {
    ...revision,
    now,
    listingObservedAt: now,
    items: coordinates.map((coordinate) => ({
      ...coordinate,
      payload: { content: "corrected" },
    })),
  });
  expect(result).toMatchObject({
    outcome: "revision-conflict",
    error: expect.any(ConcurrentModificationError),
  });
  expect(await readRow(sourceId, DOCKET_KEY)).toMatchObject({
    payload: { content: "unchanged" },
    status: RECONCILIATION_ITEM_STATUS.TERMINAL,
  });
});

const priorEcjVariant = { celex: "62022CJ0128", language: "EN" };
const listedEcjVariant = {
  ...priorEcjVariant,
  ecli: "ECLI:EU:C:2023:951",
  date: "2023-12-05",
  manifestations: ["published-first"],
};
const findokListing = {
  stammNr: 1,
  pathZip: "152/1/1.zip",
  pathPdf: "152/1/1.1.pdf",
  dokumenttyp: "Erkenntnis",
  behoerde: "BFG",
  appdat: "10.09.2026",
  gz: "RV/2100968/2026",
  titel: "Publisher title",
  gueltig: true,
  dokumentId: "ffa6f670-dc36-42cc-ae37-52683327a048",
};

test.each([
  {
    label: "EU identity-only",
    adapter: euEcjAdapter,
    oldPayload: priorEcjVariant,
    equivalent: listedEcjVariant,
    changed: {
      ...listedEcjVariant,
      manifestations: ["published-first", "published-second"],
    },
  },
  {
    label: "EU expanded listing with old hash",
    adapter: euEcjAdapter,
    oldPayload: listedEcjVariant,
    equivalent: listedEcjVariant,
    changed: { ...listedEcjVariant, ecli: "ECLI:EU:C:2023:952" },
  },
  {
    label: "Findok normalized wrapper",
    adapter: atFindokAdapter,
    oldPayload: {
      collection: "bfg",
      item: { ...findokListing, type: "document", raw: findokListing },
    },
    equivalent: { collection: "bfg", item: findokListing },
    changed: {
      collection: "bfg",
      item: { ...findokListing, titel: "Revised publisher title" },
    },
  },
])(
  "legacy $label revisions settle unchanged and reopen only on publisher changes",
  async ({ adapter, oldPayload, equivalent, changed }) => {
    const { revisionOf, revisionCompatibility } = adapter.reconciliation;
    if (revisionCompatibility === undefined) {
      panic("Expected the adapter's previous revision projection");
    }
    const sourceId = await seedSource();
    const now = new Date("2026-10-02T12:00:00Z");
    const controls = { sourceId, leaseToken: LEASE_TOKEN, now };
    await retireReconciliationItem(scopedDb, {
      ...controls,
      revisionOf: revisionCompatibility.previousRevisionOf,
      slice: SLICE,
      identityKey: DOCUMENT_KEY,
      payload: oldPayload,
      errorTag: "unkeyable",
    });
    const read = async () => await readRow(sourceId, DOCUMENT_KEY);
    expect(await read()).toMatchObject({
      status: "terminal",
      payloadHash: fingerprintReconciliationPayload(
        revisionCompatibility.previousRevisionOf(oldPayload),
      ),
    });
    const refresh = async (payload: unknown) =>
      await refreshTrackedReconciliationItems(scopedDb, {
        ...controls,
        revisionOf,
        revisionCompatibility,
        listingObservedAt: now,
        items: [{ slice: SLICE, identityKey: DOCUMENT_KEY, payload }],
      });
    await refresh(equivalent);
    expect(await read()).toMatchObject({
      payload: equivalent,
      status: "terminal",
      revivalCount: 0,
      nextAttemptAt: null,
    });
    await refresh(changed);
    expect(await read()).toEqual(
      expect.objectContaining({
        payload: changed,
        status: "parked",
        revivalCount: 1,
        nextAttemptAt: now,
      }),
    );
  },
);

test("a current Findok quarantine revision compares a changed observation only once", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  const { revisionOf } = atFindokAdapter.reconciliation;
  const old = {
    collection: "bfg",
    item: {
      type: "quarantine",
      dokumentId: "findok-quarantine:fixture",
      reason: "invalid-listing-member",
      year: 2026,
      raw: { title: "Listed item" },
    },
  };
  const counted = { projections: 0 };
  const revisions = {
    revisionOf: (payload: unknown) => {
      counted.projections++;
      return revisionOf(payload);
    },
    revisionCompatibility: {
      previousRevisionOf: () =>
        panic("A current revision does not read the legacy payload"),
    },
  };
  const scope = { sourceId, leaseToken: LEASE_TOKEN, now };
  await retireReconciliationItem(scopedDb, {
    ...scope,
    ...revisions,
    identityKey: DOCUMENT_KEY,
    slice: SLICE,
    payload: old,
    errorTag: "unkeyable",
  });
  const retained = await readRow(sourceId, DOCUMENT_KEY);
  expect(
    retained?.payloadHash?.startsWith(RECONCILIATION_REVISION_PREFIX),
  ).toBe(true);
  counted.projections = 0;
  const next = {
    ...old,
    item: { ...old.item, raw: { title: "Corrected listing" } },
  };
  await refreshTrackedReconciliationItems(scopedDb, {
    ...scope,
    ...revisions,
    listingObservedAt: now,
    items: [{ identityKey: DOCUMENT_KEY, slice: SLICE, payload: next }],
  });
  expect(counted.projections).toBe(1);
  expect(await readRow(sourceId, DOCUMENT_KEY)).toMatchObject({
    status: "parked",
    revivalCount: 1,
    payload: next,
  });
});

test("a source hold preserves two spent part attempts and proof settles the third", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  const item = {
    sourceId,
    leaseToken: LEASE_TOKEN,
    now,
    slice: SLICE,
    identityKey: DOCUMENT_KEY,
    payload: { documentId: DOCUMENT_KEY },
    revisionOf: (payload: unknown) => payload,
    errorTag: RECONCILIATION_PART_RETRY.PENDING,
  };
  for (const attempt of [1, 2]) {
    expect(
      await parkReconciliationItem(scopedDb, {
        ...item,
        retryKind: "pending-part",
      }),
    ).toEqual({ outcome: "recorded", status: "parked", attempts: attempt });
  }
  expect(
    await parkReconciliationItem(scopedDb, {
      ...item,
      retryKind: "unsettled-part",
      isolatedPart: null,
      unsettledPart: "notice",
    }),
  ).toEqual({ outcome: "recorded", status: "parked", attempts: 2 });
  const terminal = await scopedDb(
    async (tx) =>
      await recordReconciliationCanaryProofTx({
        tx,
        sourceId,
        identityKey: DOCUMENT_KEY,
        part: "notice",
        now,
      }),
  );
  expect(terminal).toMatchObject({
    attempts: 3,
    errorTag: RECONCILIATION_PART_RETRY.EXHAUSTED,
  });
  const settled = await readRow(sourceId, DOCUMENT_KEY);
  expect(settled).toMatchObject({
    status: "terminal",
    attempts: 3,
    nextAttemptAt: null,
    lastError: RECONCILIATION_PART_RETRY.EXHAUSTED,
  });
  expect(
    await scopedDb(
      async (tx) =>
        await recordReconciliationCanaryProofTx({
          tx,
          sourceId,
          identityKey: DOCUMENT_KEY,
          part: "notice",
          now,
        }),
    ),
  ).toBeUndefined();
  expect(await readRow(sourceId, DOCUMENT_KEY)).toEqual(settled);
});

test("a fresh-listing park spends and honours the terminal revival cap", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  const common = {
    sourceId,
    leaseToken: LEASE_TOKEN,
    now,
    listingObservedAt: now,
    identityKey: DOCUMENT_KEY,
    slice: SLICE,
    revisionOf: contentRevision,
    errorTag: "unkeyable" as const,
  };
  const parkFresh = async (content: string) =>
    await parkReconciliationItem(scopedDb, {
      ...common,
      payload: { content },
      freshListing: true,
      retryKind: "pending-part",
    });
  await retireReconciliationItem(scopedDb, {
    ...common,
    payload: { content: "a" },
  });
  expect(await parkFresh("b")).toEqual({
    outcome: "recorded",
    status: "parked",
    attempts: 1,
  });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toMatchObject({
    revivalCount: 1,
  });
  await retireReconciliationItem(scopedDb, {
    ...common,
    payload: { content: "b" },
  });
  expect(await parkFresh("c")).toEqual({
    outcome: "recorded",
    status: "parked",
    attempts: 1,
  });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toMatchObject({
    revivalCount: 2,
  });
  await retireReconciliationItem(scopedDb, {
    ...common,
    payload: { content: "c" },
  });
  const capped = await readRow(sourceId, DOCUMENT_KEY);
  expect(await parkFresh("d")).toMatchObject({
    outcome: "recorded",
    status: "terminal",
  });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toStrictEqual(capped);
});

test("a row retired as excluded accounts for no record its slice reports", async () => {
  const sourceId = await seedSource();
  const retire = async (
    sourceDocumentId: string,
    errorTag: RetireReconciliationItemInput["errorTag"],
  ) => {
    await retireReconciliationItem(scopedDb, {
      revisionOf: (payload) => payload,
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey:
        listingIdentityKey({ type: "document", sourceDocumentId }) ??
        panic("A document keys on its publisher id"),
      slice: SLICE,
      payload: { sourceDocumentId },
      errorTag,
      now: new Date("2026-10-02T12:00:00Z"),
    });
  };
  await retire("excluded", NON_COURT_TAG);
  await retire(
    "quarantined",
    unkeyableErrorTag({ kind: "court_code_unknown", courtCode: "ZZZZ" }),
  );
  await retire("unkeyable", unkeyableErrorTag(undefined));
  // Every retired row stays a terminal row; only two stand in for a record
  // the slice reports.
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    parked: 0,
    owed: 0,
    terminal: 3,
  });
  expect(
    await countTerminalReconciliationItemsBySlice(scopedDb, {
      sourceId,
      slices: [SLICE],
    }),
  ).toEqual(new Map([[SLICE, 2]]));
  expect(
    await countTrackedReconciliationItems(scopedDb, { sourceId, slice: SLICE }),
  ).toEqual({ parked: 0, owed: 0, terminal: 2 });
});

test("park and retire reject stale projections using the persisted hash, including legacy null hashes", async () => {
  for (const legacy of [false, true]) {
    const sourceId = await seedSource();
    const now = new Date("2026-10-02T12:00:00Z");
    const options = {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey: DOCUMENT_KEY,
      slice: SLICE,
      payload: { content: "current", position: 1 },
      revisionOf: contentRevision,
      now,
      errorTag: "unkeyable" as const,
    };
    await parkReconciliationItem(scopedDb, options);
    await db
      .update(caseLawReconciliationItems)
      .set(
        legacy
          ? { payloadHash: null }
          : { payload: { content: "obsolete", position: 1 } },
      )
      .where(eq(caseLawReconciliationItems.sourceId, sourceId));
    const before = await readRow(sourceId, DOCUMENT_KEY);
    const stale = { ...options, payload: { content: "obsolete", position: 2 } };
    expect(await parkReconciliationItem(scopedDb, stale)).toEqual({
      outcome: "revision-mismatch",
    });
    expect(await retireReconciliationItem(scopedDb, stale)).toEqual({
      outcome: "superseded",
    });
    expect(await readRow(sourceId, DOCUMENT_KEY)).toEqual(before);
  }
});

test("terminal corrections preserve attempts and stop reviving after two failed corrections", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  const options = {
    sourceId,
    leaseToken: LEASE_TOKEN,
    identityKey: DOCUMENT_KEY,
    slice: SLICE,
    payload: { content: "a" },
    revisionOf: contentRevision,
    now,
    errorTag: "unkeyable" as const,
  };
  await retireReconciliationItem(scopedDb, options);
  for (let correction = 1; correction <= 6; correction += 1) {
    const payload = { content: correction % 2 === 1 ? "b" : "a" };
    const result = await refreshTrackedReconciliationItems(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      revisionOf: contentRevision,
      now,
      listingObservedAt: now,
      items: [{ identityKey: DOCUMENT_KEY, slice: SLICE, payload }],
    });
    expect(result.outcome).toBe("refreshed");
    if (result.outcome === "refreshed") {
      expect(result.refreshedIdentityKeys.has(DOCUMENT_KEY)).toBe(
        correction <= 2,
      );
    }
    const row = await readRow(sourceId, DOCUMENT_KEY);
    expect(row?.revivalCount).toBe(Math.min(correction, 2));
    expect(row?.attempts).toBe(1 + Math.min(correction - 1, 2));
    if (correction <= 2) {
      const retired = await retireReconciliationItem(scopedDb, {
        ...options,
        payload,
      });
      expect(retired).toEqual({ outcome: "recorded" });
    } else {
      expect(row?.status).toBe(RECONCILIATION_ITEM_STATUS.TERMINAL);
    }
  }
});

test("held-item batch resolution removes only the revisions it consumed", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  for (const identityKey of [DOCUMENT_KEY, DOCKET_KEY]) {
    await parkReconciliationItem(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey,
      slice: SLICE,
      payload: PAYLOAD,
      revisionOf: (payload) => payload,
      now,
      errorTag: "unavailable",
    });
  }
  const due = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: new Date("2026-10-03T12:00:00Z"),
    limit: 10,
  });
  expect(
    await resolveReconciliationItems(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      items: due.map(({ identityKey, payloadHash }) => ({
        identityKey,
        payloadHash:
          identityKey === DOCKET_KEY
            ? fingerprintReconciliationPayload({ newer: true })
            : payloadHash,
      })),
    }),
  ).toEqual({ outcome: "superseded" });
  expect(await readRow(sourceId, DOCUMENT_KEY)).toBeUndefined();
  expect((await readRow(sourceId, DOCKET_KEY))?.payload).toEqual(PAYLOAD);
});

test("held-item batch resolution uses stored revisions despite lossy JSON numbers", async () => {
  const sourceId = await seedSource();
  const now = new Date("2026-10-02T12:00:00Z");
  for (const payloadHash of [
    null,
    fingerprintReconciliationPayload({ revision: "r1" }),
  ]) {
    await parkReconciliationItem(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey: DOCUMENT_KEY,
      slice: SLICE,
      payload: { revision: "r1" },
      revisionOf: (payload) => payload,
      now,
      errorTag: "unavailable",
    });
    await db
      .update(caseLawReconciliationItems)
      .set({
        payload: sql`'{"revision":"r1","counter":9007199254740993}'::jsonb`,
        payloadHash,
      })
      .where(eq(caseLawReconciliationItems.sourceId, sourceId));
    const due = await selectDueReconciliationItems(scopedDb, {
      sourceId,
      now: new Date("2026-10-03T12:00:00Z"),
      limit: 10,
    });
    expect(due).toHaveLength(1);
    expect(due.at(0)?.payload).toEqual({
      revision: "r1",
      counter: 9_007_199_254_740_992,
    });
    expect(JSON.stringify(due.at(0)?.payload)).not.toContain(
      "9007199254740993",
    );
    expect(
      await resolveReconciliationItems(scopedDb, {
        sourceId,
        leaseToken: LEASE_TOKEN,
        items: due,
      }),
    ).toEqual({ outcome: "recorded" });
    expect(await readRow(sourceId, DOCUMENT_KEY)).toBeUndefined();
  }
});

test("owed batches keep listing order and close at the byte bound first, then the row bound", async () => {
  const sizeOf = (payload: unknown) =>
    Buffer.byteLength(JSON.stringify(payload));
  await assertProperty(
    "owed batches keep listing order and close at the byte bound first, then the row bound",
    fc.property(
      fc.array(fc.string({ maxLength: 40 }), { maxLength: 60 }),
      fc.integer({ min: 1, max: 8 }),
      fc.integer({ min: 2, max: 120 }),
      (payloads, rows, bytes) => {
        const items = payloads.map((payload, index) => ({ index, payload }));
        const batches = owedReconciliationBatches(items, { rows, bytes });
        // Nothing lost, nothing twice, in listing order.
        expect(batches.flat().map(({ index }) => index)).toEqual(
          items.map(({ index }) => index),
        );
        for (const [at, batch] of batches.entries()) {
          const size = batch.reduce(
            (sum, { payload }) => sum + sizeOf(payload),
            0,
          );
          expect(batch.length).toBeGreaterThan(0);
          expect(batch.length).toBeLessThanOrEqual(rows);
          // Only an item larger than the bound stands alone above it.
          if (batch.length > 1) {
            expect(size).toBeLessThanOrEqual(bytes);
          }
          const next = batches.at(at + 1)?.at(0);
          if (next !== undefined) {
            expect(
              batch.length >= rows || size + sizeOf(next.payload) > bytes,
            ).toBe(true);
          }
        }
      },
    ),
    { numRuns: 100 },
  );
});
