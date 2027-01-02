import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { EMPTY_AST } from "@stll/legal-ast/document-types";

import type { ScopedDb } from "@/api/db/safe-db";
import type { StoredProcessResult } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  applyStoredDecisionBackfill,
  readStoredBackfillPayload,
} from "@/api/handlers/case-law/ingestion/pipeline/stored-decision-backfill";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { caseLawPayloadOwnerFromRow } from "@/api/lib/case-law/payload-read-authority";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

const BACKFILL_OUTCOMES = [
  {
    name: "persisted output",
    outcome: { status: "complete", inserted: true, searchVectorFailed: false },
    expected: { applied: 6, deferred: 7, identityConflicts: 2 },
  },
  {
    name: "a terminal superseded row",
    outcome: {
      status: "complete",
      inserted: false,
      kept: "nothing",
      searchVectorFailed: false,
    },
    expected: { applied: 5, deferred: 7, identityConflicts: 2 },
  },
  {
    name: "a retryable raw write",
    outcome: {
      status: "retryable",
      inserted: false,
      reason: "source-raw-write",
    },
    expected: { applied: 5, deferred: 8, identityConflicts: 2 },
  },
  {
    name: "a retryable corpus settlement",
    outcome: { status: "retryable", inserted: true, reason: "corpus-write" },
    expected: { applied: 5, deferred: 8, identityConflicts: 2 },
  },
  {
    name: "a terminal identity conflict",
    outcome: {
      status: "identity-conflict",
      inserted: false,
      sourceDocumentId: "ABCDEF0123456789ABCDEF0123456789",
    },
    expected: { applied: 5, deferred: 7, identityConflicts: 3 },
  },
] as const satisfies readonly {
  name: string;
  outcome: StoredProcessResult;
  expected: { applied: number; deferred: number; identityConflicts: number };
}[];

test.each(BACKFILL_OUTCOMES)(
  "backfill reports $name without losing its leased input identity",
  async ({ outcome, expected }) => {
    for (const sourceHash of [null, "stored-crawl-hash"]) {
      const events: string[] = [];
      const report = { applied: 5, deferred: 7, identityConflicts: 2 };
      const source = caseLawSourceRow();
      const row = {
        id: createSafeId<"caseLawDecision">(),
        sourceHash,
        sourceRawS3Key: "raw/captured-input",
      };
      const scopedDb = (async () =>
        panic(
          "The injected backfill boundaries own database access",
        )) satisfies ScopedDb;
      const sourceLease = {
        source,
        publisherHeldUntilMs: undefined,
        purpose: "ingestion",
        leaseToken: createSafeId<"caseLawSourceIngestionLease">(),
        beforeDatabaseMark: async () => {
          events.push("lease");
        },
        beforeRemoteEffect: async (effect) => await effect(),
        release: async () => undefined,
      } satisfies CaseLawSourceIngestionLease;
      const result = plainTextIngestionResult({
        caseNumber: "1 C 1/2026",
        court: "Test court",
        country: "CZE",
        language: "cs",
        fulltext: "Stored decision.",
        documentAst: EMPTY_AST,
        metadata: {},
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        rawHash: "reparsed-hash",
      });
      await applyStoredDecisionBackfill(
        { report, row, result, sourceId: source.id, scopedDb, sourceLease },
        {
          allocateObservationOrder: async (options) => {
            events.push("order");
            expect(options).toEqual({
              leaseToken: sourceLease.leaseToken,
              scopedDb,
              sourceId: source.id,
            });
            return 2n;
          },
          processDecision: async (options) => {
            events.push("persist");
            expect(options).toMatchObject({
              decisionId: row.id,
              sourceId: source.id,
              sourceRawS3Key: row.sourceRawS3Key,
              observationOrder: 2n,
              input: { rawHash: sourceHash ?? result.rawHash },
            });
            return Result.ok(outcome);
          },
        },
      );
      expect(events).toEqual(["lease", "order", "persist"]);
      expect(report).toEqual(expected);
    }
  },
);

test("a failed read of the stored payload raises the store's own error", async () => {
  const report = { mismatched: 0 };
  const id = createSafeId<"caseLawDecision">();
  const failure = new Error("the store is not reachable");
  let reads = 0;

  const raised: unknown = await readStoredBackfillPayload({
    report,
    row: { id, sourceRawS3Key: "raw/captured-input" },
    owner: caseLawPayloadOwnerFromRow({
      decisionId: id,
      generation: "1",
      redactedAt: null,
      textWithdrawnAt: null,
    }),
    readStoredRaw: async () => {
      reads += 1;
      return await Promise.reject(failure);
    },
  }).then(
    () => null,
    (error: unknown) => error,
  );

  expect(raised).toBe(failure);
  expect(reads).toBe(1);
  expect(report).toEqual({ mismatched: 0 });
});
