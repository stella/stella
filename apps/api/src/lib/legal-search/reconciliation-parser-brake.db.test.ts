import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { listingIdentityKey } from "@stll/case-law-ingestion-core/ingestion-types";
import { documentToDocx } from "@stll/docx-authoring/document";
import { createEmptyDocument } from "@stll/folio-core/server";
import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
  relations,
} from "@/api/db/schema";
import {
  classifyCourtDocxBrakeError,
  createDocxBrakeTickBudget,
  parseCourtDocxWithBrake,
  withReconciliationDocxBrakeScope,
} from "@/api/handlers/case-law/ingestion/pipeline/docx-parser-brake-scope";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import { DocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import {
  buildDocxParserBrakeVersion,
  DOCX_PARSER_BRAKE_VERSION,
} from "@/api/lib/file-scan/docx-parser-host";
import { scanUpload } from "@/api/lib/file-scan/scan-upload";
import {
  DOCX_BRAKE_MAX_ATTEMPTS_PER_TICK,
  PARSER_BRAKE_REASON,
  PARSER_BRAKE_REASONS,
} from "@/api/lib/legal-search/parser-brake-constants";
import {
  beginReconciliationParserBrakeAttempt,
  countParserBrakeHeldByReason,
  countReconciliationItems,
  deferParkedSliceRetries,
  finishReconciliationParserBrakeAttempt,
  isHeldByParserBrake,
  notHeldByParserBrake,
  parkReconciliationItem,
  recordOwedReconciliationItems,
  refreshTrackedReconciliationItems,
  selectDueReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { LIMITS } from "@/api/lib/limits";
import { WorkRefusal } from "@/api/lib/load/work-refusal";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

const { createTestPglite } = await import("@/api/tests/pglite-test-db");

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const scopedDb: ScopedDb = async (callback) =>
  await db.transaction(async (tx) => await callback(testTransaction(tx)));
const LEASE_TOKEN = createSafeId<"caseLawSourceIngestionLease">();

const docKey = (sourceDocumentId: string): string =>
  listingIdentityKey({ type: "document", sourceDocumentId }) ??
  panic(`Expected identity key for ${sourceDocumentId}`);

const createSource = async (
  keySuffix: string,
): Promise<SafeId<"caseLawSource">> => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `hu-bhgy-brake-${keySuffix}`,
    name: `Brake Test ${keySuffix}`,
    ingestionLeaseToken: LEASE_TOKEN,
    ingestionLeaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
  });
  return sourceId;
};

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

beforeAll(async () => {
  client = await createTestPglite();
  // Apply the additive Part 2 DDL on the test database before the stamped
  // migration lands so every store query and constraint check runs against real
  // Postgres columns and constraints.
  await client.exec(`
    ALTER TABLE "case_law_reconciliation_items"
      ADD COLUMN IF NOT EXISTS "parser_brake_reason" text,
      ADD COLUMN IF NOT EXISTS "parser_brake_attempts" integer,
      ADD COLUMN IF NOT EXISTS "parser_brake_version" text,
      ADD COLUMN IF NOT EXISTS "parser_brake_sha256" text;
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'case_law_reconciliation_items_parser_brake_complete'
      ) THEN
        ALTER TABLE "case_law_reconciliation_items"
          ADD CONSTRAINT "case_law_reconciliation_items_parser_brake_complete"
          CHECK (
            (
              "parser_brake_reason" IS NULL
              AND "parser_brake_attempts" IS NULL
              AND "parser_brake_version" IS NULL
              AND "parser_brake_sha256" IS NULL
            ) OR (
              "parser_brake_reason" IS NOT NULL
              AND "parser_brake_reason" IN ('started', 'docx-brake:memory', 'docx-brake:size', 'docx-brake:timeout', 'docx-brake:crash')
              AND "parser_brake_attempts" IS NOT NULL
              AND "parser_brake_attempts" >= 0
              AND "parser_brake_version" IS NOT NULL
              AND "parser_brake_sha256" IS NOT NULL
            )
          ) NOT VALID;
        ALTER TABLE "case_law_reconciliation_items"
          VALIDATE CONSTRAINT "case_law_reconciliation_items_parser_brake_complete";
      END IF;
    END $$;
  `);
  db = connect(client);
});

afterAll(async () => {
  await client.close();
});

test("memory-parked row is not due across 100 ticks, wakes after memory-limit raise with revivalCount unchanged", async () => {
  const sourceId = await createSource("memory-100-ticks");
  const identityKey = docKey("doc-mem-1");
  const baseNow = new Date("2026-06-01T00:00:00.000Z");

  await parkReconciliationItem(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    slice: "2026",
    identityKey,
    payload: { id: "doc-mem-1" },
    revisionOf: (p) => p,
    errorTag: PARSER_BRAKE_REASON.MEMORY,
    parserBrake: {
      reason: PARSER_BRAKE_REASON.MEMORY,
      attempts: 1,
      version: DOCX_PARSER_BRAKE_VERSION,
      sha256: "a".repeat(64),
    },
    now: baseNow,
  });

  const stored = await readRow(sourceId, identityKey);
  expect(stored?.status).toBe(RECONCILIATION_ITEM_STATUS.PARKED);
  expect(stored?.nextAttemptAt).not.toBeNull();
  expect(stored?.revivalCount).toBe(0);

  // Held across 100 future ticks under the same parser version.
  for (let tick = 1; tick <= 100; tick++) {
    const due = await selectDueReconciliationItems(scopedDb, {
      sourceId,
      now: new Date(baseNow.getTime() + tick * 24 * 60 * 60 * 1000),
      limit: 50,
    });
    expect(due).toEqual([]);
  }

  // Raising the memory limit changes the running brake version and wakes the
  // row automatically without a bulk write or consuming revivalCount.
  const raisedVersion = buildDocxParserBrakeVersion({
    maxRssBytes: LIMITS.docxLightWorkerRssMaxBytes + 256 * 1024 * 1024,
  });
  const woken = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: new Date(baseNow.getTime() + 101 * 24 * 60 * 60 * 1000),
    limit: 50,
    runningParserVersion: raisedVersion,
  });
  expect(woken.map((row) => row.identityKey)).toEqual([identityKey]);
  expect((await readRow(sourceId, identityKey))?.revivalCount).toBe(0);
});

test("timeout and crash stay due below 3 tries, then hold after 3rd try; busy rolls back", async () => {
  const sourceId = await createSource("timeout-and-busy");
  const identityKey = docKey("doc-timeout-1");
  const sha = "b".repeat(64);
  const t0 = new Date("2026-06-01T00:00:00.000Z");

  await parkReconciliationItem(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    slice: "2026",
    identityKey,
    payload: { id: "doc-timeout-1" },
    revisionOf: (p) => p,
    errorTag: "initial-fetch",
    now: t0,
  });

  // Busy / machine memory pressure rolls back write-before-start and never counts.
  const busyBegin = await beginReconciliationParserBrakeAttempt(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    identityKey,
    parserVersion: DOCX_PARSER_BRAKE_VERSION,
    sha256: sha,
    now: t0,
  });
  expect(busyBegin.outcome).toBe("recorded");
  if (busyBegin.outcome === "recorded") {
    expect(busyBegin.attempts).toBe(1);
    await finishReconciliationParserBrakeAttempt(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey,
      parserVersion: DOCX_PARSER_BRAKE_VERSION,
      sha256: sha,
      outcome: { type: "rollback" },
      previous: busyBegin.previous,
    });
  }
  const afterBusy = await readRow(sourceId, identityKey);
  expect(afterBusy?.parserBrakeReason).toBeNull();
  expect(afterBusy?.parserBrakeAttempts).toBeNull();

  // Attempts 1 and 2 of timeout stay due; attempt 3 holds the row.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const began = await beginReconciliationParserBrakeAttempt(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey,
      parserVersion: DOCX_PARSER_BRAKE_VERSION,
      sha256: sha,
      now: new Date(t0.getTime() + attempt * 60_000),
    });
    expect(began.outcome).toBe("recorded");
    if (began.outcome === "recorded") {
      expect(began.attempts).toBe(attempt);
      expect((await readRow(sourceId, identityKey))?.parserBrakeReason).toBe(
        PARSER_BRAKE_REASON.STARTED,
      );
      await finishReconciliationParserBrakeAttempt(scopedDb, {
        sourceId,
        leaseToken: LEASE_TOKEN,
        identityKey,
        parserVersion: DOCX_PARSER_BRAKE_VERSION,
        sha256: sha,
        outcome: { type: "failed", reason: PARSER_BRAKE_REASON.TIMEOUT },
        previous: began.previous,
      });
    }
    const due = await selectDueReconciliationItems(scopedDb, {
      sourceId,
      now: new Date("2026-07-01T00:00:00.000Z"),
      limit: 50,
    });
    if (attempt < 3) {
      expect(due.map((r) => r.identityKey)).toEqual([identityKey]);
    } else {
      expect(due).toEqual([]);
    }
  }

  // Overwriting last_error does not change the brake census (reads parser_brake_reason).
  await db
    .update(caseLawReconciliationItems)
    .set({ lastError: "overwritten-network-error" })
    .where(
      and(
        eq(caseLawReconciliationItems.sourceId, sourceId),
        eq(caseLawReconciliationItems.identityKey, identityKey),
      ),
    );
  const census = await countParserBrakeHeldByReason(scopedDb, sourceId);
  expect(census[PARSER_BRAKE_REASON.TIMEOUT]?.count).toBe(1);
  expect(census[PARSER_BRAKE_REASON.TIMEOUT]?.oldestAt).toBeInstanceOf(Date);
});

test("process crash leaving 'started' holds after 3 crashes; changed listing clears brake columns; deferParkedSliceRetries skips held rows", async () => {
  const sourceId = await createSource("started-crash-and-refresh");
  const identityKey = docKey("doc-crash-1");
  const sha = "c".repeat(64);
  const t0 = new Date("2026-06-01T00:00:00.000Z");

  await parkReconciliationItem(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    slice: "2026",
    identityKey,
    payload: { id: "doc-crash-1", rev: 1 },
    revisionOf: (p) => p,
    errorTag: "initial",
    now: t0,
  });

  for (let i = 1; i <= 3; i++) {
    await beginReconciliationParserBrakeAttempt(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey,
      parserVersion: DOCX_PARSER_BRAKE_VERSION,
      sha256: sha,
      now: new Date(t0.getTime() + i * 60_000),
    });
  }
  expect(
    await selectDueReconciliationItems(scopedDb, {
      sourceId,
      now: new Date("2026-07-01T00:00:00.000Z"),
      limit: 50,
    }),
  ).toEqual([]);

  const beforeDefer = (await readRow(sourceId, identityKey))?.nextAttemptAt;
  await deferParkedSliceRetries(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    slice: "2026",
    retryAt: new Date("2027-01-01T00:00:00.000Z"),
  });
  expect((await readRow(sourceId, identityKey))?.nextAttemptAt).toEqual(
    beforeDefer,
  );

  await refreshTrackedReconciliationItems(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    items: [
      {
        slice: "2026",
        identityKey,
        payload: { id: "doc-crash-1", rev: 2 },
      },
    ],
    revisionOf: (p) => p,
    now: new Date("2026-06-02T00:00:00.000Z"),
    listingObservedAt: new Date("2026-06-02T00:00:00.000Z"),
  });
  const afterRefresh = await readRow(sourceId, identityKey);
  expect(afterRefresh?.parserBrakeReason).toBeNull();
  expect(afterRefresh?.parserBrakeAttempts).toBeNull();
  expect(afterRefresh?.parserBrakeVersion).toBeNull();
  expect(afterRefresh?.parserBrakeSha256).toBeNull();
  expect(
    (
      await selectDueReconciliationItems(scopedDb, {
        sourceId,
        now: new Date("2026-06-02T00:00:01.000Z"),
        limit: 50,
      })
    ).map((r) => r.identityKey),
  ).toEqual([identityKey]);
});

test("all-or-none CHECK constraint rejects partial brake columns and negative attempts, accepts all-null", async () => {
  const sourceId = await createSource("check-constraint");
  const validNullId = createSafeId<"caseLawReconciliationItem">();
  await db.insert(caseLawReconciliationItems).values({
    id: validNullId,
    sourceId,
    slice: "2026",
    identityKey: "document:old-image-row",
    payload: { id: "old-image-row" },
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: new Date("2026-06-01T00:00:00.000Z"),
  });

  // Each of the 4 columns alone as NULL (with the other 3 set) must be rejected.
  const partialRows = [
    {
      identityKey: "document:null-reason",
      parserBrakeReason: null,
      parserBrakeAttempts: 1,
      parserBrakeVersion: DOCX_PARSER_BRAKE_VERSION,
      parserBrakeSha256: "d".repeat(64),
    },
    {
      identityKey: "document:null-attempts",
      parserBrakeReason: PARSER_BRAKE_REASON.MEMORY,
      parserBrakeAttempts: null,
      parserBrakeVersion: DOCX_PARSER_BRAKE_VERSION,
      parserBrakeSha256: "d".repeat(64),
    },
    {
      identityKey: "document:null-version",
      parserBrakeReason: PARSER_BRAKE_REASON.MEMORY,
      parserBrakeAttempts: 1,
      parserBrakeVersion: null,
      parserBrakeSha256: "d".repeat(64),
    },
    {
      identityKey: "document:null-sha",
      parserBrakeReason: PARSER_BRAKE_REASON.MEMORY,
      parserBrakeAttempts: 1,
      parserBrakeVersion: DOCX_PARSER_BRAKE_VERSION,
      parserBrakeSha256: null,
    },
  ];
  for (const row of partialRows) {
    const partialErr = await rejectionOf(
      db.insert(caseLawReconciliationItems).values({
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId,
        slice: "2026",
        identityKey: row.identityKey,
        payload: { id: row.identityKey },
        status: RECONCILIATION_ITEM_STATUS.PARKED,
        attempts: 1,
        nextAttemptAt: new Date("2026-06-01T00:00:00.000Z"),
        parserBrakeReason: row.parserBrakeReason,
        parserBrakeAttempts: row.parserBrakeAttempts,
        parserBrakeVersion: row.parserBrakeVersion,
        parserBrakeSha256: row.parserBrakeSha256,
      }),
    );
    expect(
      partialErr instanceof Error
        ? String(partialErr.cause)
        : String(partialErr),
    ).toContain("case_law_reconciliation_items_parser_brake_complete");
  }

  const negativeErr = await rejectionOf(
    db.insert(caseLawReconciliationItems).values({
      id: createSafeId<"caseLawReconciliationItem">(),
      sourceId,
      slice: "2026",
      identityKey: "document:negative-attempts",
      payload: { id: "negative" },
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 1,
      nextAttemptAt: new Date("2026-06-01T00:00:00.000Z"),
      parserBrakeReason: PARSER_BRAKE_REASON.TIMEOUT,
      parserBrakeAttempts: -1,
      parserBrakeVersion: DOCX_PARSER_BRAKE_VERSION,
      parserBrakeSha256: "d".repeat(64),
    }),
  );
  expect(
    negativeErr instanceof Error
      ? String(negativeErr.cause)
      : String(negativeErr),
  ).toContain("case_law_reconciliation_items_parser_brake_complete");
});

test("25-per-tick cap stops after 25 attempts and dry-run replay writes nothing", async () => {
  const sourceId = await createSource("tick-cap-and-dry-run");
  const budget = createDocxBrakeTickBudget();
  expect(budget.max).toBe(DOCX_BRAKE_MAX_ATTEMPTS_PER_TICK);
  budget.used = DOCX_BRAKE_MAX_ATTEMPTS_PER_TICK;

  const scanned = await scanUpload({
    bytes: new Uint8Array(await documentToDocx(createEmptyDocument())),
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: "decision.docx",
  });
  if (scanned.isErr()) {
    panic("Expected test DOCX scan to succeed");
  }
  const dummyFile = scanned.value;

  // 26th call in one tick refuses with busy without touching DB.
  const capErr = await rejectionOf(
    withReconciliationDocxBrakeScope(
      {
        db: scopedDb,
        sourceId,
        leaseToken: LEASE_TOKEN,
        identityKey: "document:26th",
        now: () => new Date("2026-06-01T00:00:00.000Z"),
        tickBudget: budget,
      },
      async () => await parseCourtDocxWithBrake(dummyFile, undefined),
    ),
  );
  expect(WorkRefusal.is(capErr)).toBe(true);

  // Outside a reconciliation scope (dry-run replay), writes nothing.
  const aborted = new AbortController();
  aborted.abort();
  const dryErr = await rejectionOf(
    parseCourtDocxWithBrake(dummyFile, undefined, aborted.signal),
  );
  expect(WorkRefusal.is(dryErr)).toBe(true);
  const rows = await db
    .select()
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));
  expect(rows).toEqual([]);

  // Classifier maps memory/size/timeout/crash vs busy cleanly.
  expect(
    classifyCourtDocxBrakeError(
      new DocumentParserLimitError({
        op: "parseDocx",
        reason: "memory",
        message: "m",
      }),
    ),
  ).toEqual({ kind: "failed", reason: PARSER_BRAKE_REASON.MEMORY });
  expect(
    classifyCourtDocxBrakeError(
      new DocumentParserLimitError({
        op: "parseDocx",
        reason: "size",
        message: "s",
      }),
    ),
  ).toEqual({ kind: "failed", reason: PARSER_BRAKE_REASON.SIZE });
  expect(
    classifyCourtDocxBrakeError(
      new DocumentParserLimitError({
        op: "parseDocx",
        reason: "timeout",
        message: "t",
      }),
    ),
  ).toEqual({ kind: "failed", reason: PARSER_BRAKE_REASON.TIMEOUT });
  expect(
    classifyCourtDocxBrakeError(
      new SubprocessError({
        message: "c",
        exitCode: 137,
        termination: null,
        workerStarted: true,
      }),
    ),
  ).toEqual({ kind: "failed", reason: PARSER_BRAKE_REASON.CRASH });
  // Spawn refusal / missing worker file / unstarted worker rolls back instead of holding every court DOCX.
  expect(
    classifyCourtDocxBrakeError(
      new SubprocessError({
        message: "Worker did not start: ENOENT",
        exitCode: null,
        termination: null,
      }),
    ),
  ).toEqual({ kind: "rollback" });
  expect(
    classifyCourtDocxBrakeError(
      new SubprocessError({
        message: "DOCX parser worker cancelled",
        exitCode: null,
        termination: { reason: "cancelled", signalCode: "SIGKILL" },
        workerStarted: true,
      }),
    ),
  ).toEqual({ kind: "rollback" });
  expect(
    classifyCourtDocxBrakeError(
      new WorkRefusal({
        message: "busy",
        reason: "busy",
        retryAfterMs: 1000,
        pool: "docx-light",
      }),
    ),
  ).toEqual({ kind: "rollback" });
});

test("EXPLAIN of due-read query uses the open-due index cleanly with the brake predicate", async () => {
  const sourceId = await createSource("explain-due");
  await client.exec("BEGIN; SET LOCAL enable_seqscan = off;");
  try {
    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT id, slice, identity_key, payload, payload_hash, attempts, last_error
       FROM case_law_reconciliation_items
       WHERE source_id = $1
         AND status IN ('owed', 'parked')
         AND next_attempt_at <= $2
         AND NOT COALESCE(
           parser_brake_version = $3
           AND (
             (parser_brake_reason = 'started' AND parser_brake_attempts >= 3)
             OR (parser_brake_reason = 'docx-brake:memory' AND parser_brake_attempts >= 1)
             OR (parser_brake_reason = 'docx-brake:size' AND parser_brake_attempts >= 1)
             OR (parser_brake_reason = 'docx-brake:timeout' AND parser_brake_attempts >= 3)
             OR (parser_brake_reason = 'docx-brake:crash' AND parser_brake_attempts >= 3)
           ),
           FALSE
         )
       ORDER BY next_attempt_at, id
       LIMIT 50`,
      [sourceId, "2026-06-01T00:00:00.000Z", DOCX_PARSER_BRAKE_VERSION],
    );
    const planText = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(planText).toContain("case_law_reconciliation_items_open_due_idx");
  } finally {
    await client.exec("ROLLBACK;");
  }
});

test("isHeldByParserBrake and notHeldByParserBrake partition every possible row state", async () => {
  const sourceId = await createSource("partition-property");
  const running = DOCX_PARSER_BRAKE_VERSION;
  const versions = [null, running, `${running}+older`];
  let idx = 0;

  // Insert one row for every valid combination of (version, reason, attempts 0..4) + all-null.
  await db.insert(caseLawReconciliationItems).values({
    id: createSafeId<"caseLawReconciliationItem">(),
    sourceId,
    slice: "2026",
    identityKey: `document:part-${String(idx++)}`,
    payload: { id: "null" },
    status: RECONCILIATION_ITEM_STATUS.PARKED,
    attempts: 1,
    nextAttemptAt: new Date("2026-06-01T00:00:00.000Z"),
  });

  for (const version of versions) {
    if (version === null) {
      continue;
    }
    for (const reason of PARSER_BRAKE_REASONS) {
      for (const attempts of [0, 1, 2, 3, 4]) {
        await db.insert(caseLawReconciliationItems).values({
          id: createSafeId<"caseLawReconciliationItem">(),
          sourceId,
          slice: "2026",
          identityKey: `document:part-${String(idx++)}`,
          payload: { id: `${reason}-${String(attempts)}` },
          status: RECONCILIATION_ITEM_STATUS.PARKED,
          attempts: 1,
          nextAttemptAt: new Date("2026-06-01T00:00:00.000Z"),
          parserBrakeReason: reason,
          parserBrakeAttempts: attempts,
          parserBrakeVersion: version,
          parserBrakeSha256: "e".repeat(64),
        });
      }
    }
  }

  const rows = await db
    .select({
      identityKey: caseLawReconciliationItems.identityKey,
      held: sql<boolean>`COALESCE(${isHeldByParserBrake(running)}, FALSE)`,
      notHeld: sql<boolean>`${notHeldByParserBrake(running)}`,
    })
    .from(caseLawReconciliationItems)
    .where(eq(caseLawReconciliationItems.sourceId, sourceId));

  expect(rows.length).toBe(idx);
  for (const row of rows) {
    expect(row.held !== row.notHeld).toBe(true);
  }
});

test("30-item batch sharing one tick budget stops at 25 and leaves items 26-30 untouched for next tick", async () => {
  const sourceId = await createSource("slice-walk-30-items");
  const baseNow = new Date("2026-06-01T00:00:00.000Z");
  const scanned = await scanUpload({
    bytes: new Uint8Array(await documentToDocx(createEmptyDocument())),
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: "decision.docx",
  });
  if (scanned.isErr()) {
    panic("Expected test DOCX scan to succeed");
  }

  const keys: string[] = [];
  for (let i = 1; i <= 30; i++) {
    const key = docKey(`walk-doc-${String(i)}`);
    keys.push(key);
    await parkReconciliationItem(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      slice: "2026",
      identityKey: key,
      payload: { id: i },
      revisionOf: (p) => p,
      errorTag: "queued",
      now: baseNow,
    });
  }

  const tickBudget = createDocxBrakeTickBudget(
    DOCX_BRAKE_MAX_ATTEMPTS_PER_TICK,
  );
  let processed = 0;
  let deferred = 0;
  for (const key of keys) {
    if (tickBudget.used >= tickBudget.max) {
      deferred += 1;
      continue;
    }
    const aborted = new AbortController();
    aborted.abort();
    await rejectionOf(
      withReconciliationDocxBrakeScope(
        {
          db: scopedDb,
          sourceId,
          leaseToken: LEASE_TOKEN,
          identityKey: key,
          now: () => baseNow,
          tickBudget,
        },
        async () =>
          await parseCourtDocxWithBrake(
            scanned.value,
            undefined,
            aborted.signal,
          ),
      ),
    );
    processed += 1;
  }

  expect(processed).toBe(25);
  expect(deferred).toBe(5);
  expect(tickBudget.used).toBe(25);

  // All 5 deferred items remain due with zero brake attempts spent.
  const remainingDue = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: new Date("2026-07-01T00:00:00.000Z"),
    limit: 50,
  });
  for (const key of keys.slice(25)) {
    const row = await readRow(sourceId, key);
    expect(row?.parserBrakeAttempts).toBeNull();
    expect(remainingDue.some((r) => r.identityKey === key)).toBe(true);
  }
});

test("multi-file decision: file A succeeding preserves file B timeout count and holds after 3 tries", async () => {
  const sourceId = await createSource("multi-file-decision");
  const identityKey = docKey("cz-uohs-multi-1");
  const shaA = "1".repeat(64);
  const shaB = "2".repeat(64);
  const t0 = new Date("2026-06-01T00:00:00.000Z");

  await parkReconciliationItem(scopedDb, {
    sourceId,
    leaseToken: LEASE_TOKEN,
    slice: "2026",
    identityKey,
    payload: { id: "cz-uohs-multi-1" },
    revisionOf: (p) => p,
    errorTag: "initial",
    now: t0,
  });

  for (let tick = 1; tick <= 3; tick++) {
    const tickNow = new Date(t0.getTime() + tick * 60_000);
    // File A succeeds first on every try.
    const beginA = await beginReconciliationParserBrakeAttempt(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey,
      parserVersion: DOCX_PARSER_BRAKE_VERSION,
      sha256: shaA,
      now: tickNow,
    });
    expect(beginA.outcome).toBe("recorded");
    if (beginA.outcome === "recorded") {
      await finishReconciliationParserBrakeAttempt(scopedDb, {
        sourceId,
        leaseToken: LEASE_TOKEN,
        identityKey,
        parserVersion: DOCX_PARSER_BRAKE_VERSION,
        sha256: shaA,
        outcome: { type: "succeeded" },
        previous: beginA.previous,
      });
    }

    // File B times out next on the same row.
    const beginB = await beginReconciliationParserBrakeAttempt(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      identityKey,
      parserVersion: DOCX_PARSER_BRAKE_VERSION,
      sha256: shaB,
      now: tickNow,
    });
    expect(beginB.outcome).toBe("recorded");
    if (beginB.outcome === "recorded") {
      expect(beginB.attempts).toBe(tick);
      await finishReconciliationParserBrakeAttempt(scopedDb, {
        sourceId,
        leaseToken: LEASE_TOKEN,
        identityKey,
        parserVersion: DOCX_PARSER_BRAKE_VERSION,
        sha256: shaB,
        outcome: { type: "failed", reason: PARSER_BRAKE_REASON.TIMEOUT },
        previous: beginB.previous,
      });
    }
  }

  // After 3 tries, file B is held and the row is no longer due.
  const heldRow = await readRow(sourceId, identityKey);
  expect(heldRow?.parserBrakeReason).toBe(PARSER_BRAKE_REASON.TIMEOUT);
  expect(heldRow?.parserBrakeAttempts).toBe(3);
  expect(heldRow?.parserBrakeSha256).toBe(shaB);
  expect(
    await selectDueReconciliationItems(scopedDb, {
      sourceId,
      now: new Date("2026-07-01T00:00:00.000Z"),
      limit: 50,
    }),
  ).toEqual([]);
});

test("three network errors hold nothing and orderly abort rolls back started attempt", async () => {
  const sourceId = await createSource("network-and-abort");
  const identityKey = docKey("doc-net-1");
  const t0 = new Date("2026-06-01T00:00:00.000Z");

  for (let i = 1; i <= 3; i++) {
    await parkReconciliationItem(scopedDb, {
      sourceId,
      leaseToken: LEASE_TOKEN,
      slice: "2026",
      identityKey,
      payload: { id: "doc-net-1" },
      revisionOf: (p) => p,
      errorTag: "http-503",
      now: new Date(t0.getTime() + i * 60_000),
    });
  }
  const afterNet = await readRow(sourceId, identityKey);
  expect(afterNet?.attempts).toBe(3);
  expect(afterNet?.parserBrakeReason).toBeNull();
  expect(
    (
      await selectDueReconciliationItems(scopedDb, {
        sourceId,
        now: new Date("2026-07-01T00:00:00.000Z"),
        limit: 50,
      })
    ).map((r) => r.identityKey),
  ).toEqual([identityKey]);

  // Orderly abort through parseCourtDocxWithBrake rolls back 'started'.
  const scanned = await scanUpload({
    bytes: new Uint8Array(await documentToDocx(createEmptyDocument())),
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: "decision.docx",
  });
  if (scanned.isErr()) {
    panic("Expected test DOCX scan to succeed");
  }
  const abortController = new AbortController();
  abortController.abort();
  await rejectionOf(
    withReconciliationDocxBrakeScope(
      {
        db: scopedDb,
        sourceId,
        leaseToken: LEASE_TOKEN,
        identityKey,
        now: () => new Date("2026-06-02T00:00:00.000Z"),
        tickBudget: createDocxBrakeTickBudget(),
      },
      async () =>
        await parseCourtDocxWithBrake(
          scanned.value,
          undefined,
          abortController.signal,
        ),
    ),
  );
  const afterAbort = await readRow(sourceId, identityKey);
  expect(afterAbort?.parserBrakeReason).toBeNull();
  expect(afterAbort?.parserBrakeAttempts).toBeNull();
});

test("untracked new decision meeting busy is recorded as owed (0 attempts), keeps slice incomplete, and is taken on next tick", async () => {
  const sourceId = await createSource("untracked-busy-owed");
  const identityKey = docKey("doc-new-busy-1");
  const t0 = new Date("2026-06-01T00:00:00.000Z");

  // Simulate failListedItem's insert-only owed recording when an untracked new
  // decision meets WorkRefusal(docx-light).
  const inserted = await scopedDb(
    async (tx) =>
      await recordOwedReconciliationItems(tx, {
        sourceId,
        slice: "2026",
        items: [{ identityKey, payload: { id: "doc-new-busy-1" } }],
        now: t0,
        listingObservedAt: t0,
        revisionOf: (p) => p,
      }),
  );
  expect(inserted).toBe(1);

  // Slice is NOT complete while the owed row exists, and attempts stays 0.
  const counts = await countReconciliationItems(scopedDb, sourceId);
  expect(counts).toEqual({ owed: 1, parked: 0, terminal: 0 });
  const row = await readRow(sourceId, identityKey);
  expect(row?.attempts).toBe(0);
  expect(row?.parserBrakeReason).toBeNull();

  // Next tick picks it up immediately.
  const due = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: new Date(t0.getTime() + 1000),
    limit: 50,
  });
  expect(due.map((r) => r.identityKey)).toEqual([identityKey]);

  // Repeating insert-only owed recording on an already-tracked row is a no-op.
  const second = await scopedDb(
    async (tx) =>
      await recordOwedReconciliationItems(tx, {
        sourceId,
        slice: "2026",
        items: [{ identityKey, payload: { id: "doc-new-busy-1" } }],
        now: new Date(t0.getTime() + 2000),
        listingObservedAt: new Date(t0.getTime() + 2000),
        revisionOf: (p) => p,
      }),
  );
  expect(second).toBe(0);
});
