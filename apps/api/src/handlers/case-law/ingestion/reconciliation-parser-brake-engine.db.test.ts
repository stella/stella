import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  listingIdentityKey,
  type SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  getPublisherRequestGate,
  registerPublisherRequestGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";
import { documentToDocx } from "@stll/docx-authoring/document";
import { createEmptyDocument } from "@stll/folio-core/server";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
  relations,
} from "@/api/db/schema";
import { parseCourtDocxWithBrake } from "@/api/handlers/case-law/ingestion/pipeline/docx-parser-brake-scope";
import { runReconciliationWorkUnit } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { addUtcDays, toUtcDateString } from "@/api/lib/dates";
import { DocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import {
  buildDocxParserBrakeVersion,
  DOCX_PARSER_BRAKE_VERSION,
} from "@/api/lib/file-scan/docx-parser-host";
import { scanUpload } from "@/api/lib/file-scan/scan-upload";
import { PARSER_BRAKE_REASON } from "@/api/lib/legal-search/parser-brake-constants";
import {
  countParserBrakeHeldByReason,
  countReconciliationItems,
  recordOwedReconciliationItems,
  selectDueReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { LIMITS } from "@/api/lib/limits";
import { WorkRefusal } from "@/api/lib/load/work-refusal";
import { isRecord } from "@/api/lib/type-guards";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const scopedDb: ScopedDb = async (callback) =>
  await transactionScopedDb(db)(callback);

const NOW = new Date("2026-06-15T12:00:00.000Z");
const SLICE = toUtcDateString(NOW);
const stepDay = (slice: string, offset: number): string =>
  toUtcDateString(addUtcDays(new Date(`${slice}T00:00:00.000Z`), offset));

const docKey = (id: string): string =>
  listingIdentityKey({ type: "document", sourceDocumentId: id }) ??
  panic(`Expected key for ${id}`);

const payloadId = (payload: unknown): string =>
  isRecord(payload) && typeof payload["id"] === "string"
    ? payload["id"]
    : panic("Expected string id in fixture payload");

const makeFixtureDecision = (
  id: string,
  caseNumber: string,
  fulltext: string,
) =>
  plainTextIngestionResult({
    caseNumber,
    court: "Test Court",
    country: "HUN",
    language: "hu",
    sourceDocumentId: id,
    sourceUrl: `https://case-law.example.test/${id}`,
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: id.padEnd(64, "0").slice(0, 64),
    fulltext,
    documentAst: EMPTY_AST,
    parserVersion: 1,
  });

const seedSource = async (
  suffix: string,
  adapterKey: string = ADAPTER_KEYS.HU_BHGY,
): Promise<SafeId<"caseLawSource">> => {
  const id = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id,
    adapterKey: `${adapterKey}-${suffix}`,
    name: `Engine Brake ${suffix}`,
  });
  return id;
};

const makeReconciliation = (
  buildDecision: SourceReconciliation["buildDecision"],
): SourceReconciliation => ({
  heldRequiresDetail: false,
  revisionOf: (payload) => payload,
  firstSlice: SLICE,
  sliceOf: toUtcDateString,
  nextSlice: (slice) => {
    const next = stepDay(slice, 1);
    return next > "2026-08-01" ? null : next;
  },
  previousSlice: (slice) => {
    const previous = stepDay(slice, -1);
    return previous < SLICE ? null : previous;
  },
  tipWindowDays: 2,
  listSlicePage: async () =>
    await Promise.resolve({ items: [], totalPages: 1 }),
  buildDecision,
});

const runRetryTick = async ({
  sourceId,
  adapterKey = ADAPTER_KEYS.HU_BHGY,
  reconciliation,
  now = () => NOW,
  sliceIngestBudget = 50,
}: {
  sourceId: SafeId<"caseLawSource">;
  adapterKey?: string;
  reconciliation: SourceReconciliation;
  now?: () => Date;
  sliceIngestBudget?: number;
}) =>
  await runReconciliationWorkUnit({
    publisherGate: getPublisherRequestGate(),
    adapterKey,
    sourceId,
    reconciliation,
    reparseStoredRaw: undefined,
    scopedDb,
    now,
    fetchDelayMs: 0,
    sleep: async () => {
      await Promise.resolve();
    },
    sliceIngestBudget,
    sliceRetries: new Map(),
  });

const seedOwedItems = async (
  sourceId: SafeId<"caseLawSource">,
  ids: readonly string[],
) => {
  await db
    .insert(caseLawCoverageSlices)
    .values({
      id: createSafeId<"caseLawCoverageSlice">(),
      sourceId,
      slice: SLICE,
      reported: ids.length,
      collected: 0,
      checkedAt: NOW,
    })
    .onConflictDoNothing();
  await scopedDb(
    async (tx) =>
      await recordOwedReconciliationItems(tx, {
        sourceId,
        slice: SLICE,
        items: ids.map((id) => ({
          identityKey: docKey(id),
          payload: { id },
        })),
        now: NOW,
        listingObservedAt: NOW,
        revisionOf: (p) => p,
      }),
  );
};

beforeAll(async () => {
  registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
  client = await createTestPglite();
  await client.exec(`
    ALTER TABLE "case_law_reconciliation_items"
      ADD COLUMN IF NOT EXISTS "parser_brake_reason" text,
      ADD COLUMN IF NOT EXISTS "parser_brake_attempts" integer,
      ADD COLUMN IF NOT EXISTS "parser_brake_version" text,
      ADD COLUMN IF NOT EXISTS "parser_brake_sha256" text;
  `);
  db = connect(client);
});

afterAll(async () => {
  await client.close();
});

test("real engine retry batch stops at 25 DOCX items and leaves items 26-30 untouched for next tick", async () => {
  const sourceId = await seedSource("engine-cap-25");
  const ids = Array.from({ length: 30 }, (_, i) => `cap-doc-${String(i + 1)}`);
  await seedOwedItems(sourceId, ids);

  const scanned = await scanUpload({
    bytes: new Uint8Array(await documentToDocx(createEmptyDocument())),
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: "decision.docx",
  });
  if (scanned.isErr()) {
    panic("Expected test DOCX scan to succeed");
  }

  const builtIds: string[] = [];
  const reconciliation = makeReconciliation(async (payload) => {
    const id = payloadId(payload);
    builtIds.push(id);
    await parseCourtDocxWithBrake(scanned.value, {
      detectVariables: false,
      preloadFonts: false,
    });
    return {
      type: "built",
      decision: makeFixtureDecision(
        id,
        `CASE-${id}`,
        `Decision text for ${id}`,
      ),
    };
  });

  const tick1 = await runRetryTick({ sourceId, reconciliation });
  expect(tick1.type).toBe("worked");
  expect(builtIds.length).toBe(25);
  if (tick1.type === "worked") {
    expect(tick1.summary.written).toBe(25);
    expect(tick1.summary.deferred).toBe(5);
  }

  const remainingAfterTick1 = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: new Date(NOW.getTime() + 1000),
    limit: 50,
  });
  expect(remainingAfterTick1.length).toBe(5);
  for (const row of remainingAfterTick1) {
    expect(row.attempts).toBe(0);
  }

  const tick2 = await runRetryTick({ sourceId, reconciliation });
  expect(tick2.type).toBe("worked");
  expect(builtIds.length).toBe(30);
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    owed: 0,
    parked: 0,
    terminal: 0,
  });
});

test("real engine retry batch stops after first real busy (1 download out of 30 due items)", async () => {
  const sourceId = await seedSource("engine-busy-stop");
  const ids = Array.from({ length: 30 }, (_, i) => `busy-doc-${String(i + 1)}`);
  await seedOwedItems(sourceId, ids);

  let downloads = 0;
  const reconciliation = makeReconciliation(async () => {
    downloads += 1;
    await Promise.resolve();
    throw new WorkRefusal({
      message: "DOCX worker pool is busy",
      reason: "busy",
      retryAfterMs: 1000,
      pool: "docx-light",
    });
  });

  const tick = await runRetryTick({ sourceId, reconciliation });
  expect(tick.type).toBe("worked");
  expect(downloads).toBe(1);
  if (tick.type === "worked") {
    expect(tick.summary.deferred).toBe(30);
    expect(tick.summary.failed).toBe(0);
  }
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    owed: 30,
    parked: 0,
    terminal: 0,
  });
});

test("item time-limit abort (not shutdown) parks with attempts = 1 and later nextAttemptAt", async () => {
  const sourceId = await seedSource("engine-item-timeout-abort");
  await seedOwedItems(sourceId, ["slow-multi-doc"]);

  const reconciliation = makeReconciliation(async () => {
    await Promise.resolve();
    throw new WorkRefusal({
      message: "Item fetch timeout expired during parse",
      reason: "aborted",
      retryAfterMs: 0,
      pool: "docx-light",
    });
  });

  const tick = await runRetryTick({ sourceId, reconciliation });
  expect(tick.type).toBe("worked");

  const row = (
    await db
      .select()
      .from(caseLawReconciliationItems)
      .where(eq(caseLawReconciliationItems.sourceId, sourceId))
      .limit(1)
  ).at(0);
  expect(row?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
  expect(row?.attempts).toBe(1);
  expect(row?.nextAttemptAt).not.toBeNull();
  expect((row?.nextAttemptAt?.getTime() ?? 0) > NOW.getTime()).toBe(true);
});

test("real engine: held file lets later items proceed, stays unpicked next tick, keeps source incomplete, and preserves existing stored text on breaking re-read", async () => {
  const sourceId = await seedSource("engine-held-and-preserve");
  const badId = "bad-mem-doc";
  const goodId = "good-next-doc";
  const rereadId = "reread-mem-doc";
  const originalText = "ORIGINAL STORED DECISION TEXT BYTE-FOR-BYTE";

  // 1. Seed rereadId as an already-stored fulltext decision.
  await seedOwedItems(sourceId, [rereadId]);
  const seedTick = await runRetryTick({
    sourceId,
    reconciliation: makeReconciliation(async () => {
      await Promise.resolve();
      return {
        type: "built",
        decision: makeFixtureDecision(rereadId, "CASE-REREAD-1", originalText),
      };
    }),
  });
  expect(seedTick.type).toBe("worked");

  // 2. Re-enqueue rereadId (with a changed listing revision so the engine
  // re-reads it) plus brand-new badId (hits memory) and goodId (succeeds).
  await seedOwedItems(sourceId, [badId, goodId]);

  const builtIds: string[] = [];
  const reconciliation = makeReconciliation(async (payload) => {
    const id = payloadId(payload);
    builtIds.push(id);
    if (id === badId || id === rereadId) {
      throw new DocumentParserLimitError({
        op: "parseDocx",
        reason: "memory",
        message: "exceeded memory limit",
      });
    }
    return await Promise.resolve({
      type: "built",
      decision: makeFixtureDecision(
        goodId,
        "CASE-GOOD-2",
        "Good decision text",
      ),
    });
  });

  // Tick 1: badId hits memory limit and is parked; goodId still succeeds!
  const tick1 = await runRetryTick({ sourceId, reconciliation });
  expect(tick1.type).toBe("worked");
  expect(builtIds).toEqual([badId, goodId]);

  // Breaking re-read of rereadId via a changed listing revision leaves its
  // stored fulltext byte-for-byte unchanged.
  await seedOwedItems(sourceId, [rereadId]);
  const rereadTick = await runRetryTick({
    sourceId,
    reconciliation: {
      ...reconciliation,
      listingRevisionKey: () => "rev-2",
      storedListingRevisionKey: () => "rev-1",
      listSlicePage: async () =>
        await Promise.resolve({
          items: [
            {
              identity: { type: "document", sourceDocumentId: rereadId },
              payload: { id: rereadId },
            },
          ],
          totalPages: 1,
        }),
    },
  });
  expect(rereadTick.type).toBe("worked");
  expect(builtIds).toContain(rereadId);

  const storedDecision = (
    await db
      .select({ fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          eq(caseLawDecisions.sourceDocumentId, rereadId),
        ),
      )
      .limit(1)
  ).at(0);
  expect(storedDecision?.fulltext).toBe(originalText);

  // Mark badId (and rereadId) as held by memory brake.
  await db
    .update(caseLawReconciliationItems)
    .set({
      parserBrakeReason: PARSER_BRAKE_REASON.MEMORY,
      parserBrakeAttempts: 1,
      parserBrakeVersion: DOCX_PARSER_BRAKE_VERSION,
      parserBrakeSha256: "f".repeat(64),
    })
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));

  // Tick 2 (far in the future, same version): held rows are NOT picked up,
  // and source is NOT complete while held.
  builtIds.length = 0;
  const tick2 = await runRetryTick({
    sourceId,
    reconciliation,
    now: () => new Date("2026-08-01T00:00:00.000Z"),
  });
  expect(tick2.type).not.toBe("aborted");
  expect(builtIds).toEqual([]);
  expect(await countReconciliationItems(scopedDb, sourceId)).toEqual({
    owed: 0,
    parked: 2,
    terminal: 0,
  });
  const heldCensus = await countParserBrakeHeldByReason(scopedDb, sourceId);
  expect(heldCensus[PARSER_BRAKE_REASON.MEMORY]?.count).toBe(2);

  // Raising memory limit wakes the held rows once.
  const raisedVersion = buildDocxParserBrakeVersion({
    maxRssBytes: LIMITS.docxLightWorkerRssMaxBytes + 256 * 1024 * 1024,
  });
  const dueAfterRaise = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: new Date("2026-08-01T00:00:00.000Z"),
    limit: 50,
    runningParserVersion: raisedVersion,
  });
  expect(dueAfterRaise.map((r) => r.identityKey).toSorted()).toEqual(
    [docKey(badId), docKey(rereadId)].toSorted(),
  );
});
