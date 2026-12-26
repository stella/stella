import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawSources,
} from "@/api/db/schema";
import {
  buildCzNsDecision,
  czNsAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import {
  processDecision,
  processRecoveredDecision,
  processStoredDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  conflictingDecisionRowOwnerQuery,
  conflictingSourceIdentityClaimOwnerQuery,
  sourceIdentityReservationQuery,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { processSupplement } from "@/api/handlers/case-law/ingestion/pipeline/supplement";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
} from "@/api/handlers/case-law/ingestion/replay";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { createIngestionRoleScopedDb } from "@/api/tests/pglite-test-db";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const DETAIL_HTML = `<!doctype html><html><body>
  <font face="Times New Roman">
  <table>
    <tr><td>Spisová značka</td><td>21 Cdo 100/2024</td></tr>
    <tr><td>Datum rozhodnutí</td><td>15.03.2024</td></tr>
    <tr><td>Typ rozhodnutí</td><td>Rozsudek</td></tr>
    <tr><td>ECLI</td><td>ECLI:CZ:NS:2024:21.CDO.100.2024.1</td></tr>
  </table>
  </font>
</body></html>`;

const PRINT_HTML = `<!doctype html><html><body>
  <div id="text">
    <font face="Times New Roman">
    <p>Nejvyšší soud rozhodl v právní věci žalobce o zaplacení částky.</p>
    <p>Dovolání není přípustné podle § 237 o. s. ř.</p>
    </font>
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
    const testFetchState = createTestFetch();
    const scopedDb = createIngestionRoleScopedDb(db);
    const createdSourceIds: SafeId<"caseLawSource">[] = [];
    let fake: FakeS3;

    beforeEach(() => {
      fake = startFakeS3();
    });

    afterEach(async () => {
      testFetchState.restore();
      fake.stop();
      await deleteCreatedSources();
    });

    cleanUp(async () => {
      for (const id of createdSourceIds) {
        await db.delete(caseLawSources).where(eq(caseLawSources.id, id));
      }
      createdSourceIds.length = 0;
    });

    const deleteCreatedSources = async () => {
      for (const id of createdSourceIds) {
        const rows = await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, id));
        for (const row of rows) {
          await db
            .delete(caseLawDecisionAliases)
            .where(eq(caseLawDecisionAliases.retiredDecisionId, row.id));
          await db
            .delete(caseLawDecisionAliases)
            .where(eq(caseLawDecisionAliases.canonicalDecisionId, row.id));
        }
        await db.delete(caseLawSources).where(eq(caseLawSources.id, id));
      }
      createdSourceIds.length = 0;
    };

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

      // Second replay of the exact same retained bytes (lowercase listing) stays
      // at a fixed point and keeps the canonical uppercase id.
      const second = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: true,
        onlyIds: [rowId],
        raw: envelope,
      });
      expect(second.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(0);
      expect(second.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
      const [boundAfterSecond] = await db
        .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, rowId));
      expect(boundAfterSecond?.sourceDocumentId).toBe(UNID_A);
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

    test("non-canonical lowercase stored id column is refused, and production owner queries use their exact indexes", async () => {
      const sourceId = await createSource();
      const lowercaseRowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_A.toLowerCase(),
        unidInUrl: UNID_A.toLowerCase(),
      });
      const nullRowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });
      const lowercaseBefore = await readRowSnapshot(lowercaseRowId);

      // A stored id column in another spelling is refused as identity-mismatch, never silently a second row.
      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: czNsAdapter,
          write,
          onlyIds: [lowercaseRowId],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(lowercaseRowId)).toBe(lowercaseBefore);

      // Seed enough rows and ANALYZE so planner statistics reflect realistic
      // per-source cardinality regardless of test order (--seed=1..5).
      const extraRows = Array.from({ length: 25 }, (_, index) => {
        const id = createSafeId<"caseLawDecision">();
        const hex = `${String(index).padStart(4, "0")}0000000000000000000000000000`;
        const url = urlFor(hex);
        return {
          id,
          sourceId,
          caseNumber: `21 Cdo ${1000 + index}/2024`,
          court: "Nejvyšší soud",
          country: "CZE",
          language: "cs",
          sourceDocumentId: hex,
          sourceUrl: url,
          documentUrl: url,
          sourceRawS3Key: `case-law/raw/${sourceId}/legacy/${id}`,
          sourceRawContentType: "text/html",
          fulltext: "Placeholder decision text.",
          documentAst: EMPTY_AST,
          sourceHash: `hash-${id}`,
          parserVersion: 0,
        };
      });
      await db.insert(caseLawDecisions).values(extraRows);
      await db.execute(sql`ANALYZE case_law_decisions`);
      await db.execute(sql`ANALYZE case_law_decision_source_identities`);

      // Explain the exact SQL emitted by the production query builders (not a handwritten copy).
      const explainQuery = async (
        tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
        query: { sql: string; params: unknown[] },
      ): Promise<string> => {
        const parts = query.sql.split(/\$(\d+)/gu);
        const chunks = [sql.raw("EXPLAIN (FORMAT TEXT) ")];
        for (let index = 0; index < parts.length; index += 2) {
          const literal = parts.at(index);
          if (literal !== undefined && literal.length > 0) {
            chunks.push(sql.raw(literal));
          }
          const paramToken = parts.at(index + 1);
          if (paramToken !== undefined) {
            chunks.push(sql`${query.params.at(Number(paramToken) - 1)}`);
          }
        }
        const plan = await tx.execute(sql.join(chunks));
        return JSON.stringify(plan);
      };
      const { decisionsPlan, claimsPlan } = await scopedDb(async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        const rowQuery = conflictingDecisionRowOwnerQuery(tx, {
          sourceId,
          candidates: [UNID_A, UNID_B],
          decisionId: nullRowId,
        }).toSQL();
        const claimQuery = conflictingSourceIdentityClaimOwnerQuery(tx, {
          sourceId,
          candidates: [UNID_A, UNID_B],
          decisionId: nullRowId,
        }).toSQL();
        return {
          decisionsPlan: await explainQuery(tx, rowQuery),
          claimsPlan: await explainQuery(tx, claimQuery),
        };
      });
      expect(decisionsPlan).toContain("case_law_decisions_source_document_idx");
      expect(claimsPlan).toContain("case_law_decision_source_identities_pk");
    });

    test("concurrent mixed-case crawl beside a null-id replay produces one canonical row and one claim", async () => {
      const sourceId = await createSource();
      const mixedUnid = "AbCdEf0123456789aBcDeF0123456789";
      const canonical = mixedUnid.toUpperCase();
      const nullRowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: mixedUnid,
      });

      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : input.toString();
          return await Promise.resolve(
            new Response(
              url.includes("/WebSearch/") ? DETAIL_HTML : PRINT_HTML,
              { status: 200 },
            ),
          );
        }),
      );
      const built = await buildCzNsDecision({
        unid: mixedUnid,
        caseNumber: "21 Cdo 100/2024",
      });
      testFetchState.restore();
      if (built.type !== "built") {
        throw new TypeError("Expected cz-ns crawl build to succeed");
      }
      expect(built.decision.sourceDocumentId).toBe(canonical);

      const crawlPromise = processDecision({
        sourceId,
        scopedDb,
        input: built.decision,
        observedAt: new Date("2026-12-26T10:00:00Z"),
        observationOrder: 10n,
      });
      const replayPromise = runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: true,
        onlyIds: [nullRowId],
      });
      await Promise.all([crawlPromise, replayPromise]);

      const rows = await db
        .select({
          id: caseLawDecisions.id,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      const rowsHoldingCanonical = rows.filter(
        (row) => row.sourceDocumentId === canonical,
      );
      expect(rowsHoldingCanonical).toHaveLength(1);

      const canonicalOwnerId = rowsHoldingCanonical.at(0)?.id;
      if (canonicalOwnerId === undefined) {
        throw new TypeError("Expected one canonical decision owner");
      }

      const claims = await db
        .select({
          sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
          decisionId: caseLawDecisionSourceIdentities.decisionId,
        })
        .from(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
      expect(claims).toEqual([
        {
          sourceDocumentId: canonical,
          decisionId: canonicalOwnerId,
        },
      ]);
    });

    test("claim held by a decision with null or other id, and claim through an alias, both refuse preview and write", async () => {
      const sourceId = await createSource();
      const claimerNullId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_C,
      });
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId,
        sourceDocumentId: UNID_A,
        decisionId: claimerNullId,
      });
      const targetA = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });
      const targetABefore = await readRowSnapshot(targetA);

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: czNsAdapter,
          write,
          onlyIds: [targetA],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(targetA)).toBe(targetABefore);

      // Claim pointing at a retired twin aliased to a canonical decision.
      const canonicalId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_C,
        unidInUrl: UNID_C,
      });
      const retiredHolderId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_C,
      });
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: retiredHolderId,
        canonicalDecisionId: canonicalId,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      });
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId,
        sourceDocumentId: UNID_B,
        decisionId: retiredHolderId,
      });
      const targetB = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_B,
      });
      const targetBBefore = await readRowSnapshot(targetB);

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: czNsAdapter,
          write,
          onlyIds: [targetB],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(targetB)).toBe(targetBBefore);
    });

    test("retired null-id stored row is refused on preview and write with nothing bound or claimed", async () => {
      const sourceId = await createSource();
      const canonicalId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_C,
        unidInUrl: UNID_C,
      });
      const retiredNullId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: retiredNullId,
        canonicalDecisionId: canonicalId,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      });
      const retiredBefore = await readRowSnapshot(retiredNullId);

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: czNsAdapter,
          write,
          onlyIds: [retiredNullId],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(retiredNullId)).toBe(retiredBefore);

      const claims = await db
        .select({
          sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
        })
        .from(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
      expect(claims).toEqual([]);
    });

    test("raw key changed between read and bind on a second connection leaves nothing bound and no claim", async () => {
      const sourceId = await createSource();
      const rowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });
      const originalRawKey = `case-law/raw/${sourceId}/legacy/${rowId}`;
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

      // Second connection updates source_raw_s3_key before stored replay binds.
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const other = openClient().db;
        await other
          .update(caseLawDecisions)
          .set({
            sourceRawS3Key: `case-law/raw/${sourceId}/legacy/${rowId}-v2`,
          })
          .where(eq(caseLawDecisions.id, rowId));
      });

      const outcome = await processStoredDecision({
        sourceId,
        scopedDb,
        decisionId: rowId,
        sourceRawS3Key: originalRawKey,
        input: reparsed.result,
        observedAt: new Date("2026-12-26T10:00:00Z"),
        observationOrder: 10n,
      });
      expect(outcome.isOk()).toBe(true);
      expect(outcome.unwrap()).toEqual({
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: false,
        reason: PROCESS_DECISION_RETRY_REASON.CONTENTION,
      });

      const [afterRow] = await db
        .select({
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, rowId));
      expect(afterRow?.sourceDocumentId).toBeNull();
      expect(afterRow?.sourceRawS3Key).toBe(
        `case-law/raw/${sourceId}/legacy/${rowId}-v2`,
      );

      const claims = await db
        .select({
          sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
        })
        .from(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
      expect(claims).toEqual([]);
    });

    test("alias candidate held by another row is refused on preview and write", async () => {
      const sourceId = await createSource();
      await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_B,
        unidInUrl: UNID_B,
      });
      const nullRowId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });
      const nullBefore = await readRowSnapshot(nullRowId);

      const aliasAdapter = stubCzNsAdapter(async (stored) => {
        const parsed = await czNsAdapter.reparseStoredRaw?.(stored);
        if (parsed?.type !== "parsed") {
          throw new TypeError("Expected cz-ns reparseStoredRaw to parse");
        }
        return {
          ...parsed,
          result: {
            ...parsed.result,
            sourceDocumentIdAliases: [UNID_B],
          },
        };
      });

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: aliasAdapter,
          write,
          onlyIds: [nullRowId],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(nullRowId)).toBe(nullBefore);
    });

    test("two null-id rows in one batch naming the same id: preview and write both accept the first and reject the second", async () => {
      const sourceId = await createSource();
      const firstId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });
      const secondId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: null,
        unidInUrl: UNID_A,
      });

      const preview = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: false,
        onlyIds: [firstId, secondId],
      });
      expect(preview.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
      expect(preview.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
      expect(
        preview.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
      ).toBe(1);

      const applied = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: true,
        onlyIds: [firstId, secondId],
      });
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
      expect(
        applied.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
      ).toBe(1);
    });

    test("populated row A whose reparse names alias Y claimed by B is refused on preview and write; twin retired into A is not a conflict", async () => {
      const sourceId = await createSource();
      const rowA = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_A,
        unidInUrl: UNID_A,
      });
      const rowB = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_C,
        unidInUrl: UNID_C,
      });
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId,
        sourceDocumentId: UNID_B,
        decisionId: rowB,
      });
      const aBefore = await readRowSnapshot(rowA);
      const bBefore = await readRowSnapshot(rowB);

      const aliasAdapter = stubCzNsAdapter(async (stored) => {
        const parsed = await czNsAdapter.reparseStoredRaw?.(stored);
        if (parsed?.type !== "parsed") {
          throw new TypeError("Expected cz-ns reparseStoredRaw to parse");
        }
        return {
          ...parsed,
          result: {
            ...parsed.result,
            sourceDocumentIdAliases: [UNID_B],
          },
        };
      });

      for (const write of [false, true]) {
        const report = await runReplay({
          sourceId,
          adapter: aliasAdapter,
          write,
          onlyIds: [rowA],
        });
        expect(report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        expect(
          report.rejections[STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH],
        ).toBe(1);
      }
      expect(await readRowSnapshot(rowA)).toBe(aBefore);
      expect(await readRowSnapshot(rowB)).toBe(bBefore);

      // Now retire rowB into rowA: canonical owner through an alias is A itself, so A's replay succeeds.
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: rowB,
        canonicalDecisionId: rowA,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      });
      const previewSelf = await runReplay({
        sourceId,
        adapter: aliasAdapter,
        write: false,
        onlyIds: [rowA],
      });
      expect(previewSelf.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
      const writeSelf = await runReplay({
        sourceId,
        adapter: aliasAdapter,
        write: true,
        onlyIds: [rowA],
      });
      expect(writeSelf.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
    });

    test("supplement leaving a retired former holder returns IDENTITY_CONFLICT and detaches nothing", async () => {
      const sourceId = await createSource();
      const canonicalId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_B,
        unidInUrl: UNID_B,
      });
      const formerId = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_A,
        unidInUrl: UNID_A,
      });
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: formerId,
        canonicalDecisionId: canonicalId,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
      });

      const supplementDocId = "SUPP-CONFLICT-1";
      await db.insert(caseLawDecisionSupplements).values({
        sourceId,
        sourceDocumentId: supplementDocId,
        kind: DECISION_SUPPLEMENT_KIND.REASONS,
        caseNumber: "21 Cdo 100/2024",
        court: "Nejvyšší soud",
        language: "cs",
        judgmentDecisionTypes: ["rozsudek"],
        decisionId: formerId,
        sourceHash: "supp-hash-1",
        mergedSourceHash: "supp-hash-1",
        fulltext: "Odůvodnění rozhodnutí.",
        documentAst: EMPTY_AST,
        metadata: {},
        observedAt: new Date("2026-12-26T10:00:00Z"),
      });

      const movedRaw = new TextEncoder().encode(
        JSON.stringify({
          webHtml: DETAIL_HTML.replace("21 Cdo 100/2024", "21 Cdo 999/2024"),
          printHtml: PRINT_HTML,
        }),
      );
      const parsedMoved = await czNsAdapter.reparseStoredRaw?.({
        raw: movedRaw,
        contentType: "text/html",
        caseNumber: "21 Cdo 999/2024",
        sourceDocumentId: UNID_C,
        language: "cs",
        court: "Nejvyšší soud",
        ecli: null,
        decisionDate: "2024-03-15",
        decisionType: "rozsudek",
        sourceUrl: urlFor(UNID_C),
        documentUrl: urlFor(UNID_C),
        metadata: {},
      });
      if (parsedMoved?.type !== "parsed") {
        throw new TypeError("Expected parsed moved supplement document");
      }

      let order = 50n;
      const result = await processSupplement({
        supplement: {
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          target: {
            decisionTypes: ["rozsudek"],
          },
          document: {
            ...parsedMoved.result,
            sourceDocumentId: supplementDocId,
            sourceRaw: undefined,
            sourceRawContentType: undefined,
          },
        },
        sourceId,
        scopedDb,
        observedAt: new Date("2026-12-26T10:00:00Z"),
        nextObservationOrder: async () => {
          order += 1n;
          return order;
        },
        reparseStoredRaw: async (stored) => {
          const parsed = await czNsAdapter.reparseStoredRaw?.(stored);
          if (parsed === undefined) {
            throw new TypeError("Expected cz-ns reparseStoredRaw");
          }
          return parsed;
        },
        readStoredRaw: async () => await Promise.resolve(Result.ok(LEGACY_RAW)),
      });

      expect(result.isOk()).toBe(true);
      expect(result.unwrap()).toMatchObject({
        status: PROCESS_DECISION_STATUS.IDENTITY_CONFLICT,
        retired: true,
      });

      // Supplement stays attached to formerId; nothing was detached.
      const [afterSupp] = await db
        .select({ decisionId: caseLawDecisionSupplements.decisionId })
        .from(caseLawDecisionSupplements)
        .where(
          eq(caseLawDecisionSupplements.sourceDocumentId, supplementDocId),
        );
      expect(afterSupp?.decisionId).toBe(formerId);
    });

    test("cz-us stored replay takes over an abandoned reservation pointing to a nonexistent decision on both preview and write", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      createdSourceIds.push(sourceId);
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: ADAPTER_KEYS.CZ_US,
        name: `cz-us abandoned claim test ${sourceId}`,
      });
      const rowA = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_A,
        unidInUrl: UNID_A,
      });
      const nonexistentDecisionId = createSafeId<"caseLawDecision">();
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId,
        sourceDocumentId: UNID_A,
        decisionId: nonexistentDecisionId,
      });

      const preview = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: false,
        onlyIds: [rowA],
      });
      expect(preview.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
      expect(preview.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(0);

      const applied = await runReplay({
        sourceId,
        adapter: czNsAdapter,
        write: true,
        onlyIds: [rowA],
      });
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
      expect(applied.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(0);

      const claims = await db
        .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
        .from(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
      expect(claims).toEqual([{ decisionId: rowA }]);
    });

    test("crawl write on an existing reservation uses ON CONFLICT DO NOTHING and leaves xmin/xmax unchanged", async () => {
      const sourceId = await createSource();
      const rowA = await seedRow({
        sourceId,
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_A,
        unidInUrl: UNID_A,
      });
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId,
        sourceDocumentId: UNID_A,
        decisionId: rowA,
      });

      const crawlSql = await scopedDb(
        async (tx) =>
          await Promise.resolve(
            sourceIdentityReservationQuery(tx, {
              sourceId,
              decisionId: rowA,
              identities: [UNID_A],
            })
              .toSQL()
              .sql.toLowerCase(),
          ),
      );
      expect(crawlSql).toContain("do nothing");
      expect(crawlSql).not.toContain("do update");

      const [before] = await db
        .select({
          xmin: sql<string>`xmin::text`,
          xmax: sql<string>`xmax::text`,
        })
        .from(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));

      const parsed = await czNsAdapter.reparseStoredRaw?.({
        raw: LEGACY_RAW,
        contentType: "text/html",
        caseNumber: "21 Cdo 100/2024",
        sourceDocumentId: UNID_A,
        language: "cs",
        court: "Nejvyšší soud",
        ecli: "ECLI:CZ:NS:2024:21.CDO.100.2024.1",
        decisionDate: "2024-03-15",
        decisionType: "rozsudek",
        sourceUrl: urlFor(UNID_A),
        documentUrl: urlFor(UNID_A),
        metadata: {},
      });
      if (parsed?.type !== "parsed") {
        throw new TypeError("Expected cz-ns reparse to parse");
      }

      const outcome = await processDecision({
        sourceId,
        scopedDb,
        input: parsed.result,
        observedAt: new Date("2026-12-26T10:00:00Z"),
        observationOrder: 10n,
      });
      expect(outcome.isOk()).toBe(true);

      const [after] = await db
        .select({
          xmin: sql<string>`xmin::text`,
          xmax: sql<string>`xmax::text`,
        })
        .from(caseLawDecisionSourceIdentities)
        .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
      expect(after).toEqual(before);
    });

    test("scopedDb runs pipeline transactions as stella_ingestion", async () => {
      const role = await scopedDb(async (tx) => {
        const result = await tx.execute<{ current_user: string }>(
          sql`SELECT current_user`,
        );
        return result.at(0)?.current_user;
      });
      expect(role).toBe("stella_ingestion");
    });

    const matrixStates = [
      { hasId: false, retired: false, conflict: "none" },
      { hasId: false, retired: false, conflict: "row" },
      { hasId: false, retired: false, conflict: "claim" },
      { hasId: false, retired: true, conflict: "none" },
      { hasId: true, retired: false, conflict: "none" },
      { hasId: true, retired: false, conflict: "row" },
      { hasId: true, retired: false, conflict: "claim" },
      { hasId: true, retired: true, conflict: "none" },
    ] as const;

    for (const state of matrixStates) {
      test(`preview equals write: hasId=${String(state.hasId)} retired=${String(state.retired)} conflict=${state.conflict}`, async () => {
        const sourceId = await createSource();
        const targetId = await seedRow({
          sourceId,
          caseNumber: "21 Cdo 100/2024",
          sourceDocumentId: state.hasId ? UNID_A : null,
          unidInUrl: UNID_A,
        });

        if (state.retired) {
          const canonicalId = await seedRow({
            sourceId,
            caseNumber: "21 Cdo 100/2024",
            sourceDocumentId: UNID_C,
            unidInUrl: UNID_C,
          });
          await db.insert(caseLawDecisionAliases).values({
            retiredDecisionId: targetId,
            canonicalDecisionId: canonicalId,
            pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
          });
        }

        const conflictId = state.hasId ? UNID_B : UNID_A;
        if (state.conflict === "row") {
          await seedRow({
            sourceId,
            caseNumber: "21 Cdo 100/2024",
            sourceDocumentId: conflictId,
            unidInUrl: conflictId,
          });
        } else if (state.conflict === "claim") {
          const otherId = await seedRow({
            sourceId,
            caseNumber: "21 Cdo 100/2024",
            sourceDocumentId: null,
            unidInUrl: UNID_C,
          });
          await db.insert(caseLawDecisionSourceIdentities).values({
            sourceId,
            sourceDocumentId: conflictId,
            decisionId: otherId,
          });
        }

        const adapter =
          state.hasId && state.conflict !== "none"
            ? stubCzNsAdapter(async (stored) => {
                const parsed = await czNsAdapter.reparseStoredRaw?.(stored);
                if (parsed?.type !== "parsed") {
                  throw new TypeError("Expected cz-ns reparseStoredRaw");
                }
                return {
                  ...parsed,
                  result: {
                    ...parsed.result,
                    sourceDocumentIdAliases: [UNID_B],
                  },
                };
              })
            : czNsAdapter;

        const preview = await runReplay({
          sourceId,
          adapter,
          write: false,
          onlyIds: [targetId],
        });
        const applied = await runReplay({
          sourceId,
          adapter,
          write: true,
          onlyIds: [targetId],
        });

        const expectRejected = state.retired || state.conflict !== "none";
        if (expectRejected) {
          expect(preview.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
          expect(applied.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
        } else {
          expect(preview.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
          expect(applied.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
        }
      });
    }
  });
}
