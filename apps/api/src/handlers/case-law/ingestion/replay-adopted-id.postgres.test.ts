import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
} from "@/api/db/schema";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { processRecoveredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
} from "@/api/handlers/case-law/ingestion/replay";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const DETAIL_HTML = `<!doctype html><html><body>
  <table>
    <tr><td>Spisová značka</td><td>21 Cdo 100/2024</td></tr>
    <tr><td>Datum rozhodnutí</td><td>15.03.2024</td></tr>
    <tr><td>Typ rozhodnutí</td><td>Rozsudek</td></tr>
    <tr><td>ECLI</td><td>ECLI:CZ:NS:2024:21.CDO.100.2024.1</td></tr>
  </table>
</body></html>`;

const PRINT_HTML = `<!doctype html><html><body>
  <div id="text">
    <p>Nejvyšší soud rozhodl v právní věci žalobce o zaplacení částky.</p>
    <p>Dovolání není přípustné podle § 237 o. s. ř.</p>
  </div>
</body></html>`;

const LEGACY_RAW = new TextEncoder().encode(
  JSON.stringify({ webHtml: DETAIL_HTML, printHtml: PRINT_HTML }),
);

const UNID_A = "ABCDEF0123456789ABCDEF0123456789";
const UNID_B = "11223344556677889900AABBCCDDEEFF";
const UNID_C = "99887766554433221100FFEEDDCCBBAA";

const urlFor = (unid: string) =>
  `https://rozhodnuti.nsoud.cz/Judikatura/judikatura_ns.nsf/WebSearch/${unid}?openDocument`;

const stubCzNsAdapter = (
  reparse: NonNullable<SourceAdapter["reparseStoredRaw"]>,
): SourceAdapter => ({
  ...czNsAdapter,
  reparseStoredRaw: reparse,
});

if (!databaseUrl || !enabled) {
  describe.skip("replay adopted source document id", () => {
    test("requires an explicitly enabled Postgres database", () => {
      expect(enabled && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("replay adopted source document id", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const scopedDb: ScopedDb = async (callback) =>
      await db.transaction(callback);
    const createdSourceIds: SafeId<"caseLawSource">[] = [];
    let fake: FakeS3;

    beforeEach(() => {
      fake = startFakeS3();
    });

    afterEach(async () => {
      fake.stop();
      for (const id of createdSourceIds) {
        await db.delete(caseLawSources).where(eq(caseLawSources.id, id));
      }
      createdSourceIds.length = 0;
    });

    cleanUp(async () => {
      for (const id of createdSourceIds) {
        await db.delete(caseLawSources).where(eq(caseLawSources.id, id));
      }
      createdSourceIds.length = 0;
    });

    const createSource = async () => {
      const sourceId = createSafeId<"caseLawSource">();
      createdSourceIds.push(sourceId);
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: ADAPTER_KEYS.CZ_NS,
        name: `cz-ns adopted id test ${sourceId}`,
      });
      return sourceId;
    };

    const seedRow = async ({
      sourceId,
      caseNumber,
      sourceDocumentId,
      unidInUrl,
    }: {
      sourceId: SafeId<"caseLawSource">;
      caseNumber: string;
      sourceDocumentId: string | null;
      unidInUrl: string;
    }) => {
      const id = createSafeId<"caseLawDecision">();
      const url = urlFor(unidInUrl);
      await db.insert(caseLawDecisions).values({
        id,
        sourceId,
        caseNumber,
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        sourceDocumentId,
        sourceUrl: url,
        documentUrl: url,
        sourceRawS3Key: `case-law/raw/${sourceId}/legacy/${id}`,
        sourceRawContentType: "text/html",
        sourceHash: "0".repeat(64),
        sourceHashVersion: 0,
        parserVersion: 1,
        fulltext: "Old stored text",
        documentAst: EMPTY_AST,
        metadata: {},
      });
      return id;
    };

    const readRowSnapshot = async (id: SafeId<"caseLawDecision">) => {
      const [row] = await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id));
      return JSON.stringify(row, (_key, value: unknown) =>
        typeof value === "bigint" ? `${value}n` : value,
      );
    };

    const runReplay = async ({
      sourceId,
      adapter,
      write,
      onlyIds,
      raw = LEGACY_RAW,
    }: {
      sourceId: SafeId<"caseLawSource">;
      adapter: SourceAdapter;
      write: boolean;
      onlyIds?: readonly [
        SafeId<"caseLawDecision">,
        ...SafeId<"caseLawDecision">[],
      ];
      raw?: Uint8Array;
    }) => {
      const sourceLease = write
        ? await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })
        : null;
      if (write && sourceLease === null) {
        throw new TypeError("Expected source ingestion lease to be free");
      }
      try {
        const outcome = await replayCaseLawSource({
          fieldPreview: false,
          adapter,
          scopedDb,
          sourceId,
          scope:
            onlyIds === undefined
              ? CASE_LAW_REPLAY_SCOPE.SOURCE
              : { type: "decisions", decisionIds: onlyIds },
          readStoredRaw: async () => await Promise.resolve(raw),
          sourceLease,
          bound: { type: "at-most", limit: 10 },
          pageSize: 10,
        });
        if (outcome.type !== "ran") {
          throw new TypeError(`Expected replay to run, got ${outcome.type}`);
        }
        return outcome.report;
      } finally {
        await sourceLease?.release();
      }
    };

    test("null-id row adopts the id on the same row, keeps row count, writes claim row, and preview equals write", async () => {
      const sourceId = await createSource();
      const rowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });

      const preview = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: false,
      });
      expect(preview.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
      expect(preview.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(0);

      const applied = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: true,
      });
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(0);

      const rows = await db
        .select({
          id: caseLawDecisions.id,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      expect(rows).toEqual([{ id: rowId, sourceDocumentId: UNID_A }]);

      const claims = await db
        .select({
          decisionId: caseLawDecisionSourceIdentities.decisionId,
          sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
        })
        .from(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
      expect(claims).toEqual([{ decisionId: rowId, sourceDocumentId: UNID_A }]);
    });

    for (const withClaim of [true, false]) {
      test(`conflicting owner (${withClaim ? "with claim" : "without claim"}) is refused on preview and write, leaves both rows unchanged, and continues to the next row`, async () => {
        const sourceId = await createSource();
        const holderId = await seedRow({
          sourceId,
          caseNumber: "21 Cdo 100/2024",
          sourceDocumentId: UNID_A,
          unidInUrl: UNID_A,
        });
        if (withClaim) {
          await db.insert(caseLawDecisionSourceIdentities).values({
            sourceId,
            sourceDocumentId: UNID_A,
            decisionId: holderId,
          });
        }
        const conflictingNullId = await seedRow({
          sourceId,
          caseNumber: "21 Cdo 100/2024",
          sourceDocumentId: null,
          unidInUrl: UNID_A,
        });
        const nextNullId = await seedRow({
          sourceId,
          caseNumber: "21 Cdo 100/2024",
          sourceDocumentId: null,
          unidInUrl: UNID_B,
        });

        const holderBefore = await readRowSnapshot(holderId);
        const nullBefore = await readRowSnapshot(conflictingNullId);

        const preview = await runReplay({
          sourceId,
          adapter: czNsAdapter,
          write: false,
          onlyIds: [conflictingNullId, nextNullId],
        });
        expect(preview.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          preview.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
        expect(preview.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
        expect(preview.outcomes[REPLAY_ROW_OUTCOME.RETRYABLE]).toBe(0);

        const applied = await runReplay({
          sourceId,
          adapter: czNsAdapter,
          write: true,
          onlyIds: [conflictingNullId, nextNullId],
        });
        expect(applied.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          applied.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
        expect(applied.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
        expect(applied.outcomes[REPLAY_ROW_OUTCOME.RETRYABLE]).toBe(0);

        expect(await readRowSnapshot(holderId)).toBe(holderBefore);
        expect(await readRowSnapshot(conflictingNullId)).toBe(nullBefore);

        const [nextAfter] = await db
          .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, nextNullId));
        expect(nextAfter?.sourceDocumentId).toBe(UNID_B);
      });
    }

    test("undeclared adoption on a null-id row and replacing an existing id are both refused on preview and write", async () => {
      const sourceId = await createSource();
      const nullRowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });
      const heldRowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_B,
        unidInUrl: UNID_B,
      });

      const nullBefore = await readRowSnapshot(nullRowId);
      const heldBefore = await readRowSnapshot(heldRowId);

      const undeclaredAdapter = stubCzNsAdapter(async (stored) => {
        const parsed = await czNsAdapter.reparseStoredRaw?.(stored);
        if (parsed?.type !== "parsed") {
          throw new TypeError("Expected cz-ns reparseStoredRaw to parse");
        }
        return { type: "parsed", result: parsed.result };
      });

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: undeclaredAdapter,
          write,
          onlyIds: [nullRowId],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(nullRowId)).toBe(nullBefore);

      const replacingAdapter = stubCzNsAdapter(async (stored) => {
        const parsed = await czNsAdapter.reparseStoredRaw?.(stored);
        if (parsed?.type !== "parsed") {
          throw new TypeError("Expected cz-ns reparseStoredRaw to parse");
        }
        return {
          type: "parsed",
          result: { ...parsed.result, sourceDocumentId: UNID_C },
          adoptedSourceDocumentId: UNID_C,
        };
      });

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: replacingAdapter,
          write,
          onlyIds: [heldRowId],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(heldRowId)).toBe(heldBefore);
    });

    test("lowercase URL id adopts in the crawl's uppercase spelling and detects an uppercase holder as conflict", async () => {
      const sourceId = await createSource();
      const firstId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A.toLowerCase(),
      });

      const applied = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: true,
        onlyIds: [firstId],
      });
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);

      const [bound] = await db
        .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, firstId));
      expect(bound?.sourceDocumentId).toBe(UNID_A);

      const secondId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A.toLowerCase(),
      });
      const secondBefore = await readRowSnapshot(secondId);

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: czNsAdapter,
          write,
          onlyIds: [secondId],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(secondId)).toBe(secondBefore);
    });

    test("an enveloped null-id row adopts the listing row's id on the same row", async () => {
      const sourceId = await createSource();
      const rowId = createSafeId<"caseLawDecision">();
      const envelope = new TextEncoder().encode(
        encodeSourceRawEnvelope({
          detail: DETAIL_HTML,
          print: PRINT_HTML,
          listing: JSON.stringify({
            unid: UNID_A.toLowerCase(),
            caseNumber: "21 Cdo 100/2024",
          }),
        }),
      );
      await db.insert(caseLawDecisions).values({
        id: rowId,
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        sourceDocumentId: null,
        sourceUrl: urlFor(UNID_A),
        documentUrl: urlFor(UNID_A),
        sourceRawS3Key: `case-law/raw/${sourceId}/envelope/${rowId}`,
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        sourceHash: "0".repeat(64),
        sourceHashVersion: 0,
        parserVersion: 1,
        fulltext: "Old stored text",
        documentAst: EMPTY_AST,
        metadata: {},
      });

      const preview = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: false,
        onlyIds: [rowId],
        raw: envelope,
      });
      expect(preview.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);

      const applied = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: true,
        onlyIds: [rowId],
        raw: envelope,
      });
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);

      const [bound] = await db
        .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, rowId));
      expect(bound?.sourceDocumentId).toBe(UNID_A);
    });

    test("recovery provenance on a null-id row whose id another row holds keeps origin/main contention behavior", async () => {
      const sourceId = await createSource();
      const holderId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_A,
        unidInUrl: UNID_A,
      });
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId,
        sourceDocumentId: UNID_A,
        decisionId: holderId,
      });
      const nullRowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });

      const reparsed = await czNsAdapter.reparseStoredRaw?.({
        raw: LEGACY_RAW,
        contentType: "text/html",
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        language: "cs",
        court: "Nejvyšší soud",
        ecli: null,
        decisionDate: null,
        decisionType: null,
        sourceUrl: urlFor(UNID_A),
        documentUrl: urlFor(UNID_A),
        metadata: {},
      });
      if (reparsed?.type !== "parsed") {
        throw new TypeError("Expected cz-ns reparseStoredRaw to parse");
      }

      const outcome = await processRecoveredDecision({
        sourceId,
        scopedDb,
        input: reparsed.result,
        observedAt: new Date("2026-12-26T10:00:00Z"),
        observationOrder: 10n,
        fence: {
          decisionId: nullRowId,
          sourceDocumentId: UNID_A,
          sourceObservationOrder: null,
          sourceHash: "0".repeat(64),
          sourceHashVersion: 0,
          sourceRawS3Key: `case-law/raw/${sourceId}/legacy/${nullRowId}`,
          rowFingerprint: "f".repeat(64),
        },
      });
      expect(outcome.isOk()).toBe(true);
      expect(outcome.unwrap()).toEqual({
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: false,
        reason: PROCESS_DECISION_RETRY_REASON.CONTENTION,
      });
    });
  });
}
