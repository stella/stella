import { panic, Result } from "better-result";
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  and,
  desc,
  eq,
  getColumns,
  inArray,
  isNotNull,
  lt,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import * as fc from "fast-check";
import { zstdCompressSync } from "node:zlib";
import * as v from "valibot";

import { isOwnKey } from "@stll/api-contract/own-key";
import { PARSER_VERSIONS } from "@stll/case-law-ingestion-core/case-law-consts";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import { OBSERVATION_DETAIL } from "@stll/case-law-ingestion-core/partial-observation";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitationDoctrineReviews,
  caseLawCitationReviews,
  caseLawCitations,
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisionAnchorRedirects,
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisionMassime,
  caseLawDecisionReviews,
  caseLawDecisions,
  caseLawDecisionSupplements,
  caseLawDroppedCopies,
  caseLawJudges,
  caseLawPolarityRules,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
  corpusIndexProjectionStates as queue,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { backfillCaseLawSlugs } from "@/api/handlers/case-law/decisions/slug-backfill";
import { CASE_LAW_CITATION_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import {
  processDecision,
  processStoredDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { settleReplacementTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-reread";
import type { GraphTurn } from "@/api/handlers/case-law/ingestion/pipeline/graph-turns";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import {
  relinkUnmatchedDecisionJudgesPage,
  replaceDecisionJudges,
} from "@/api/handlers/case-law/judges/decision-judges";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createDbAnalysisStore } from "@/api/lib/case-law/analysis-store-core";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { resolveCitationBatch } from "@/api/lib/case-law/citation-resolution";
import { REPLAY_ENROLMENT } from "@/api/lib/case-law/replay-policy";
import { claimNext } from "@/api/lib/case-law/reread-ledger";
import {
  createSealedRereadRunTx,
  settleRereadItemTx,
} from "@/api/lib/case-law/reread-store";
import { currentRowSql } from "@/api/lib/case-law/saved-decision-state";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import {
  isCorpusObjectInUseTx,
  reconcileCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  RAW_LAYOUT_MODE,
  reconcileCaseLawRawLayoutPage,
} from "@/api/lib/legal-search/case-law-raw-layout";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  corpusKeys,
  planCorpusDocumentWrite,
  writeCorpusDocument,
} from "@/api/lib/legal-search/corpus-storage";
import { mirrorSourceRedistributionStep } from "@/api/lib/scheduler/tasks/case-law-source-redistribution-mirror";
import {
  TRIM_ROW_COLUMNS,
  trimColumnRow,
} from "@/api/scripts/corpus-column-trim";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import {
  replacementFixture,
  rereadFixtureEntries,
} from "@/api/tests/helpers/decision-reread";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { withTestFetchInterceptor } from "@/api/tests/helpers/test-fetch";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createIngestionRoleScopedDb } from "@/api/tests/pglite-test-db";

import { czNsAdapter } from "../adapters/cz-ns";
import { rereadPolicy } from "../reread-columns";
import {
  createList,
  listHistory,
  offlineGate,
  reportList,
  restoreCheck,
  restoreList,
  runList,
  stopList,
} from "../reread-list";
import { prepareReread, readPrior, type RereadContext } from "../reread-run";
import { markSupplementsMerged } from "../supplement-composition";
import * as mirror from "./corpus-mirror";
import { hasPreparedUsableAst } from "./decision-projection";
import {
  planStoredDerivations,
  writeStoredDerivationsTx,
} from "./decision-stored-derivations";
import type { CaseLawCorpusDependencies } from "./dependencies";
import { stampHistoricalPartPresence } from "./document-canary";
import {
  allocateSourceObservationOrder,
  BULK_LOAD_OBSERVATION,
} from "./source-observation";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("replacement interleavings", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("replacement interleavings", () => {
    const database = openGatedTestDatabase(databaseUrl);
    const { db, cleanUp } = database;
    const scopedDb = transactionScopedDb(db);
    const ingestionDb = createIngestionRoleScopedDb(db);
    const controls = {
      maintenance: scopedDb,
      signal: new AbortController().signal,
      clock: () => 0,
      admitted: async () => await Promise.resolve(true),
      wait: async () => await Promise.resolve(),
    };
    const lost = 86;
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const sourceId = createSafeId<"caseLawSource">();
    const ids: SafeId<"caseLawDecision">[] = [];
    const contract = async () =>
      await Promise.resolve(sourceContractForAdapter("cz-ns"));

    beforeAll(async () => {
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: "cz-ns",
        name: "Nejvyšší soud",
        enabled: false,
      });
    });
    afterEach(async () => {
      if (ids.length) {
        await db
          .delete(caseLawDecisionAliases)
          .where(inArray(caseLawDecisionAliases.retiredDecisionId, ids));
      }
      // An interrupted worker can leave an expired lease even on a finished run.
      await db
        .update(caseLawSources)
        .set({ ingestionLeaseToken: null, ingestionLeaseExpiresAt: null })
        .where(eq(caseLawSources.id, sourceId));
      await db
        .delete(caseLawRereadRuns)
        .where(eq(caseLawRereadRuns.sourceId, sourceId));
    });
    cleanUp(async () => {
      if (ids.length > 0) {
        await db
          .delete(caseLawCorpusUploadIntents)
          .where(inArray(caseLawCorpusUploadIntents.decisionId, ids));
        await db
          .delete(caseLawDroppedCopies)
          .where(inArray(caseLawDroppedCopies.decisionId, ids));

        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, ids));
      }
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    });

    const seed = async () => {
      const fixture = replacementFixture(sourceId, ingestionDb);
      ids.push(fixture.row.id);
      await insertProjectedFixtureDecisions(db, [fixture.row]);
      const options = await fixture.protect();
      expect(options.gate.type).toBe("allow");
      const item = async () =>
        (
          await db
            .select()
            .from(caseLawRereadItems)
            .where(eq(caseLawRereadItems.runId, options.item.runId))
        ).at(0);
      const decision = async () =>
        (
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, options.decisionId))
        ).at(0);
      return { options, item, decision, row: fixture.row };
    };

    const parserVersion = PARSER_VERSIONS["cz-ns"];
    const seal = async (
      ctx: RereadContext,
      decisionIds: SafeId<"caseLawDecision">[],
      stopAfter = decisionIds.length,
    ) => {
      const entries: Parameters<
        typeof createSealedRereadRunTx
      >[1]["entries"][number][] = [];
      for (const decisionId of decisionIds) {
        const plan = await prepareReread(ctx, decisionId);
        if (typeof plan === "string") {
          return panic(plan);
        }
        entries.push({
          decisionId,
          inputDigest: plan.inputDigest,
          outputDigest: plan.outputDigest,
        });
      }
      return await ingestionDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion,
            entries,
            stopAfter,
          }),
      );
    };
    const makeList = async (size: number, stopAfter: number) => {
      const rows = Array.from({ length: size }, () => ({
        id: createSafeId<"caseLawDecision">(),
        sourceId,
        country: "CZE",
        court: "Nejvyšší soud",
        language: "cs",
        caseNumber: "26 Cdo 1/2021",
      }));
      await insertProjectedFixtureDecisions(db, rows);
      const listed = rows.map((r) => r.id);
      const { runId } = await ingestionDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            stopAfter,
            parserVersion,
            entries: rereadFixtureEntries(listed),
          }),
      );
      await db
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, listed));
      return runId;
    };
    test("the operator gate refuses both publisher entry points before any network work", () => {
      expect(() => offlineGate.createPublisherRequestSlot()).toThrow(
        "Offline reread",
      );
      expect(() => offlineGate.openPublisherConnection()).toThrow(
        "Offline reread",
      );
    });
    const citedNumber = "7 Cdo 100/2026";
    const storedFixture = async (extra = "", reference = "") => {
      const text = `Soud žalobu zamít.${reference}`;
      const { row, base, gateInput } = replacementFixture(
        sourceId,
        ingestionDb,
        reference ? { ruling: text } : text,
        extra,
      );
      ids.push(row.id);
      const html = new TextDecoder()
        .decode(gateInput.rawBytes)
        .replace("zamítl.", () => `zamítl.${reference}`)
        .replace(
          "</table>",
          "<tr><td><b><font>Datum rozhodnutí:</font></b></td><td><b><font>15.06.2021</font></b></td></tr><tr><td><b><font>Typ rozhodnutí:</font></b></td><td><b><font>judgment</font></b></td></tr></table>",
        );
      const sourceRaw = JSON.stringify({ printHtml: html, webHtml: html });
      const sourceHash = sourceFingerprint({ sourceRaw });
      const sourceRawS3Key = row.sourceRawS3Key.replace(
        row.sourceHash,
        () => sourceHash,
      );
      await insertProjectedFixtureDecisions(db, [
        {
          ...row,
          sourceRawS3Key,
          sourceHash,
          sourceRawContentType: "text/html",
          sourceDocumentId: row.id.replaceAll("-", "").toUpperCase(),
          sourceObservationOrder: 0n,
          citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION - 1,
        },
      ]);
      const objects = new Map<string, Uint8Array>();
      const corpus = {
        mode: "dual-write",
        readBytes: {
          readObject: async (options) =>
            objects.get(options.key) ??
            (await base.corpus.readBytes.readObject(options)),
        },
        transfer: {
          layout: "objects",
          writeObjects: async (input) => {
            const plan = planCorpusDocumentWrite(input);
            if (plan.type !== "put") {
              return await Promise.resolve(Result.ok(plan));
            }
            const { written } = plan;
            for (const [key, value] of [
              [written.textKey, input.text],
              [written.astKey, JSON.stringify(input.ast)],
              [written.sectionsKey, JSON.stringify(input.sections)],
            ] as const) {
              objects.set(key, zstdCompressSync(Buffer.from(value ?? "")));
            }
            return await Promise.resolve(
              Result.ok({ type: "written" as const, written }),
            );
          },
        },
      } satisfies CaseLawCorpusDependencies;
      const ctx = {
        ...base,
        corpus,
        raw: async () =>
          await Promise.resolve(Result.ok(new TextEncoder().encode(sourceRaw))),
      };
      return { row, ctx, objects };
    };
    test("preview excludes a separate parsed original before reading objects", async () => {
      const { row, ctx } = await storedFixture();
      await db
        .update(caseLawDecisions)
        .set({
          parsedSourceRawS3Key: row.sourceRawS3Key,
          parsedSourceHash: row.sourceHash,
          parsedSourceHashVersion: 1,
        })
        .where(eq(caseLawDecisions.id, row.id));
      expect(
        await createList(ctx, {
          decisionIds: [row.id],
          stopAfter: 1,
          apply: false,
        }),
      ).toEqual({ separate_parsed_original: 1 });
    });

    test("preview deduplicates the file and only one concurrent apply seals the list", async () => {
      const { row, ctx } = await storedFixture();
      const options = {
        decisionIds: [row.id, row.id, createSafeId<"caseLawDecision">()],
        stopAfter: 1,
      };
      const lines: unknown[] = [];
      expect(
        await createList(ctx, {
          ...options,
          apply: false,
          progress: (value) => {
            lines.push(value);
          },
        }),
      ).toEqual({
        eligible: 1,
        not_in_source: 1,
      });
      const classes = expect.arrayContaining(["original_aligned"]);
      expect(lines).toEqual([
        {
          id: row.id,
          status: "eligible",
          reason: "eligible",
          diffClasses: classes,
        },
        {
          id: options.decisionIds.at(-1),
          status: "refused",
          reason: "not_in_source",
          diffClasses: [],
        },
      ]);
      expect(await listHistory(ctx)).toEqual({
        blocked: null,
        changedLast30Days: 0,
      });
      const apply = async () =>
        await createList(ctx, { ...options, apply: true });
      const race = await Promise.allSettled([apply(), apply()]);
      expect(
        race.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect((await listHistory(ctx)).blocked).toBe("active");
      const sealed = await db
        .select()
        .from(caseLawRereadRuns)
        .where(eq(caseLawRereadRuns.sourceId, sourceId));
      expect(sealed).toMatchObject([{ listedCount: 1, status: "active" }]);
      const runId = sealed.at(0)?.id ?? panic("Missing run");
      expect(await reportList(scopedDb, runId, true)).toMatchObject({
        preview: { action: "process", atMost: 1 },
        attempts: 0,
        pending: 1,
        groups: [{ diffClasses: { [row.id]: classes } }],
      });
      const stop = new AbortController();
      const raw = async () => {
        stop.abort();
        return await ctx.raw();
      };
      expect(
        await runList({ ...ctx, raw }, runId, {
          ...controls,
          signal: stop.signal,
        }),
      ).toBe(75);
      expect(await reportList(scopedDb, runId, true)).toMatchObject({
        changed: 1,
        groups: [{ ids: [row.id], diffClasses: { [row.id]: classes } }],
      });
      expect(await runList(ctx, runId, controls)).toBe(0);
    });

    for (const step of [
      "claim",
      "source lease",
      "observation",
      "replacement",
      "reservation",
      "transfer",
      "mirror",
      "lease release",
      "completion",
      "restore",
    ]) {
      // timeout: start an isolated worker and reopen the same committed data after its exit.
      test(`restart after ${step}`, async () => {
        const { row, ctx } = await storedFixture();
        const { runId } = await seal(ctx, [row.id]);
        const storage = startFakeS3();
        try {
          (
            await writeCorpusDocument({
              documentId: row.id,
              jurisdiction: row.country,
              text: row.fulltext,
              sections: row.sections,
              ast: row.documentAst,
              stored: null,
            })
          ).unwrap();
          const child = Bun.spawn(
            [
              process.execPath,
              "test",
              "--preload",
              "./src/tests/setup-env.ts",
              `${import.meta.dir}/../../../../tests/fixtures/case-law-reread-interrupt.db.fixture.ts`,
            ],
            {
              env: {
                ...process.env,
                REREAD_TEST_CASE: JSON.stringify({
                  cut: step,
                  raw: new TextDecoder().decode((await ctx.raw()).unwrap()),
                  run: runId,
                  source: sourceId,
                  store: storage.endpoint,
                }),
              },
              stdout: "ignore",
              stderr: "pipe",
              timeout: 45_000,
            },
          );
          const [code, errors] = await Promise.all([
            child.exited,
            child.stderr.text(),
          ]);
          expect(code, errors).toBe(lost);
          await db
            .update(caseLawSources)
            .set({ ingestionLeaseExpiresAt: new Date(0) })
            .where(
              and(
                eq(caseLawSources.id, sourceId),
                isNotNull(caseLawSources.ingestionLeaseToken),
              ),
            );
          await db
            .update(caseLawRereadItems)
            .set({ leaseUntil: new Date(0) })
            .where(
              and(
                eq(caseLawRereadItems.runId, runId),
                eq(caseLawRereadItems.state, "pending"),
              ),
            );
          const fresh = {
            ...ctx,
            corpus: {
              mode: "dual-write",
              transfer: {
                layout: "objects",
                writeObjects: writeCorpusDocument,
              },
            } satisfies CaseLawCorpusDependencies,
          };
          const pending = ["replacement", "reservation", "transfer"].includes(
            step,
          );
          expect(await runList(fresh, runId, controls)).toBe(pending ? 75 : 0);
          expect(await reportList(scopedDb, runId, false)).toMatchObject({
            changed: 1,
            openMirrors: Number(pending),
          });
          const lines: unknown[] = [];
          expect(
            await restoreList(fresh, runId, {
              ...controls,
              apply: true,
              progress: (value) => {
                lines.push(value);
              },
            }),
          ).toBe(0);
          expect(lines.at(0)).toMatchObject({
            id: row.id,
            reason: step === "restore" ? "already_restored" : "restored",
          });
          const [live] = await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, row.id));
          expect(live).toMatchObject({
            fulltext: row.fulltext,
            documentAst: row.documentAst,
            contentHash: row.contentHash,
            corpusMirrorStatus: "settled",
          });
        } finally {
          storage.stop();
        }
      }, 60_000);
    }
    // timeout: repeat a complete database write for every interrupted operation.
    test(
      "a fresh worker recovers after every committed transaction and object read",
      async () => {
        const exercise = async (cut: number) => {
          const { row, ctx } = await storedFixture();
          const { runId } = await seal(ctx, [row.id]);
          const stop = new AbortController();
          let step = 0;
          const boundary = () => {
            if (++step === cut) {
              stop.abort();
              panic("Lost worker");
            }
          };
          // Once the worker dies even its cleanup transactions cannot commit.
          const interrupted =
            (handle: ScopedDb): ScopedDb =>
            async (work) => {
              stop.signal.throwIfAborted();
              const result = await handle(work);
              boundary();
              return result;
            };
          const raw = async () => {
            const result = await ctx.raw();
            boundary();
            return result;
          };
          const read = ctx.corpus.readBytes.readObject;
          const corpus: CaseLawCorpusDependencies = {
            ...ctx.corpus,
            mode: "off",
            readBytes: {
              readObject: async (options) => {
                const bytes = await read(options);
                boundary();
                return bytes;
              },
            },
          };
          const result = await Result.tryPromise(
            async () =>
              await runList(
                { ...ctx, corpus, raw, scopedDb: interrupted(ingestionDb) },
                runId,
                {
                  ...controls,
                  maintenance: interrupted(scopedDb),
                  signal: stop.signal,
                },
              ),
          );
          if (cut === 0) {
            expect(result.unwrap()).toBe(0);
            return step;
          }
          expect(stop.signal.aborted).toBe(true);
          await db
            .update(caseLawSources)
            .set({ ingestionLeaseExpiresAt: new Date(0) })
            .where(
              and(
                eq(caseLawSources.id, sourceId),
                isNotNull(caseLawSources.ingestionLeaseToken),
              ),
            );
          await db
            .update(caseLawRereadItems)
            .set({ leaseUntil: new Date(0) })
            .where(
              and(
                eq(caseLawRereadItems.runId, runId),
                eq(caseLawRereadItems.state, "pending"),
              ),
            );
          expect(
            await runList(
              { ...ctx, corpus: { ...ctx.corpus, mode: "off" } },
              runId,
              controls,
            ),
          ).toBe(0);
          expect(await reportList(scopedDb, runId, false)).toMatchObject({
            changed: 1,
            pending: 0,
          });
          const [stored] = await db
            .select({ fulltext: caseLawDecisions.fulltext })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, row.id));
          expect(stored?.fulltext).toContain("Soud žalobu zamítl.");
          return step;
        };
        const steps = await exercise(0);
        expect(steps).toBeGreaterThan(5);
        for (let cut = 1; cut <= steps; cut++) {
          await exercise(cut);
        }
      },
      { timeout: 60_000 },
    );

    for (const mismatch of ["version", "input", "output"] as const) {
      test(`sealed ${mismatch} mismatch leaves the decision untouched`, async () => {
        const { row, ctx } = await storedFixture();
        const plan = await prepareReread(ctx, row.id);
        if (typeof plan === "string") {
          panic(plan);
        }
        const { runId } = await ingestionDb(
          async (tx) =>
            await createSealedRereadRunTx(tx, {
              sourceId,
              parserVersion: parserVersion + (mismatch === "version" ? 1 : 0),
              entries: [
                {
                  decisionId: row.id,
                  inputDigest:
                    mismatch === "input" ? "a".repeat(64) : plan.inputDigest,
                  outputDigest:
                    mismatch === "output" ? "b".repeat(64) : plan.outputDigest,
                },
              ],
            }),
        );
        const read = async () =>
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, row.id));
        const before = await read();
        expect(await runList(ctx, runId, controls)).toBe(
          mismatch === "input" ? 0 : 1,
        );
        expect(await read()).toEqual(before);
        expect(await reportList(scopedDb, runId, false)).toMatchObject(
          mismatch === "input"
            ? { moved: 1 }
            : {
                status: "stopped",
                stopReason:
                  mismatch === "version" ? "reader_version" : "output_changed",
              },
        );
      });
    }
    test("a reclaimed lease fences its previous writer even after a complete plan", async () => {
      const { options, decision, item } = await seed();
      const { runId } = options.item;
      const a = await claimNext(scopedDb, runId, 1);
      if (typeof a !== "object") {
        panic("Missing lease");
      }
      const original = await decision();
      await db
        .update(caseLawRereadItems)
        .set({ leaseUntil: new Date(0) })
        .where(eq(caseLawRereadItems.runId, runId));
      expect(await claimNext(scopedDb, runId, 1)).toBe("retry");
      const b = await claimNext(scopedDb, runId, 1);
      if (typeof b !== "object") {
        panic("Missing takeover");
      }
      (await processStoredDecision({ ...options, item: a }, contract)).unwrap();
      expect(await decision()).toEqual(original);
      expect(await item()).toEqual(
        expect.objectContaining({
          state: "pending",
          leaseUntil: b.leaseUntil,
        }),
      );
      (await processStoredDecision({ ...options, item: b }, contract)).unwrap();
      expect(await item()).toMatchObject({ state: "done" });
    });
    test("technical attempts survive separate workers and stop after the third", async () => {
      const { row, base } = replacementFixture(sourceId, ingestionDb);
      ids.push(row.id);
      await insertProjectedFixtureDecisions(db, [row]);
      const other = await storedFixture();
      const { runId } = await ingestionDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion,
            entries: rereadFixtureEntries([row.id, other.row.id]),
          }),
      );
      const calls = { n: 0 };
      for (const attempt of [1, 2, 3]) {
        const stop = new AbortController();
        const raw = () => {
          calls.n++;
          stop.abort();
          return panic("Storage unavailable");
        };
        expect(
          await runList({ ...base, raw }, runId, {
            ...controls,
            signal: stop.signal,
          }),
        ).toBe(attempt === 3 ? 1 : 75);
        expect(calls.n).toBe(attempt);
        const first = (
          await db
            .select()
            .from(caseLawRereadItems)
            .where(eq(caseLawRereadItems.runId, runId))
            .orderBy(caseLawRereadItems.seq)
        ).at(0);
        expect(first?.leaseUntil).toBeNull();
        expect(first?.state).toBe(attempt === 3 ? "refused" : "pending");
      }
      expect(await runList(base, runId, controls)).toBe(1);
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        pending: 1,
        refused: { technical: 1 },
      });
    });
    for (const [listedCount, stopAfter] of [
      [201, null],
      [1, 201],
      [201, 200],
    ] as const) {
      test(`sealed claim bounds ${listedCount} entries with stop-after ${stopAfter ?? "unset"}`, async () => {
        const runId = createSafeId<"caseLawRereadRun">();
        const members = Array.from({ length: listedCount }, () =>
          createSafeId<"caseLawDecision">(),
        );
        await db.insert(caseLawRereadRuns).values({
          id: runId,
          sourceId,
          parserVersion,
          listedCount,
          stopAfter,
          sealedAt: null,
        });
        await db.insert(caseLawRereadItems).values(
          rereadFixtureEntries(members).map((entry, index) => ({
            ...entry,
            runId,
            seq: index + 1,
          })),
        );
        await db
          .update(caseLawRereadRuns)
          .set({ sealedAt: sql`now()` })
          .where(eq(caseLawRereadRuns.id, runId));
        const claim = claimNext(scopedDb, runId, parserVersion);
        if (stopAfter === 200) {
          expect(await claim).toMatchObject({ seq: 1 });
        } else {
          expect(String(await rejectionOf(claim))).toContain(
            "Reread limit is 200",
          );
        }
      });
    }

    test("sealing snapshots entries before awaiting the source lock", async () => {
      const { row } = await storedFixture();
      const entries = rereadFixtureEntries([row.id]);
      const { runId } = await ingestionDb(async (tx) => {
        const pending = createSealedRereadRunTx(tx, {
          sourceId,
          parserVersion,
          entries,
        });
        for (const entry of entries) {
          entry.decisionId = createSafeId<"caseLawDecision">();
        }
        entries.length = 0;
        return await pending;
      });
      expect(await claimNext(scopedDb, runId, parserVersion)).toMatchObject({
        decisionId: row.id,
      });
    });

    // timeout: two workers perform 20 separate PostgreSQL settlements.
    test(
      "two workers restart an abandoned lease and stop at exactly the sealed cap",
      async () => {
        const runId = await makeList(40, 20);
        const { base: ctx } = replacementFixture(sourceId, ingestionDb);
        let time = 0;
        const held = {
          ...controls,
          clock: () => time,
          admitted: async () => await Promise.resolve(false),
          wait: async () => {
            time += 300_001;
          },
        };
        expect(await runList(ctx, runId, held)).toBe(75);
        expect(time).toBe(600_002);
        const claim = await claimNext(scopedDb, runId, parserVersion);
        expect(claim).toMatchObject({ seq: 1 });
        expect(
          await Promise.all([
            runList(ctx, runId, controls),
            runList(ctx, runId, controls),
          ]),
        ).toEqual([75, 75]);
        expect(await reportList(scopedDb, runId, false)).toMatchObject({
          moved: 19,
          pending: 21,
        });
        await db
          .update(caseLawRereadItems)
          .set({ leaseUntil: new Date(0) })
          .where(
            eq(
              caseLawRereadItems.decisionId,
              typeof claim !== "object"
                ? panic("Missing claim")
                : claim.decisionId,
            ),
          );
        const run = async () => await runList(ctx, runId, controls);
        expect(await Promise.all([run(), run()])).toContain(0);
        expect(await run()).toBe(0);
        expect(await reportList(scopedDb, runId, false)).toMatchObject({
          listed: 40,
          moved: 20,
          pending: 20,
        });
      },
      { timeout: 60_000 },
    );

    // timeout: the window requires 101 independent commits.
    test(
      "the eleventh refusal stops the full window across restarts",
      async () => {
        const runId = await makeList(102, 102);
        const { base } = replacementFixture(sourceId, ingestionDb);
        const refuse = async (seq: number) =>
          await ingestionDb(
            async (tx) =>
              await settleRereadItemTx(tx, {
                runId,
                seq,
                outcome: {
                  state: "refused",
                  refusalReason: "identity_changed",
                },
              }),
          );
        for (let seq = 1; seq <= 100; seq++) {
          if (seq > 90) {
            await refuse(seq);
          } else {
            await ingestionDb(
              async (tx) =>
                await settleRereadItemTx(tx, {
                  runId,
                  seq,
                  outcome: { state: "unchanged" },
                }),
            );
          }
        }
        expect(await claimNext(scopedDb, runId, parserVersion)).toMatchObject({
          seq: 101,
        });
        await refuse(101);
        expect(await runList(base, runId, controls)).toBe(1);
        expect(await reportList(scopedDb, runId, false)).toMatchObject({
          pending: 1,
          refused: { identity_changed: 11 },
        });
      },
      { timeout: 30_000 },
    );

    const storedBatch = async (size: number) => {
      const fixtures = [];
      const readers = new Map<
        string,
        Awaited<ReturnType<typeof storedFixture>>["ctx"]["corpus"]["readBytes"]
      >();
      for (let index = 0; index < size; index++) {
        const fixture = await storedFixture();
        fixtures.push(fixture);
        const { row, ctx } = fixture;
        for (const key of [row.textS3Key, row.astS3Key, row.normalizedS3Key]) {
          readers.set(key, ctx.corpus.readBytes);
        }
      }
      const { ctx } = fixtures.at(0) ?? panic("Missing fixture");
      // The batch transfer stores every new generation in this shared store.
      const corpus = {
        ...ctx.corpus,
        readBytes: {
          readObject: async (options) =>
            await (readers.get(options.key) ?? ctx.corpus.readBytes).readObject(
              options,
            ),
        },
      } satisfies CaseLawCorpusDependencies;
      const decisionIds = fixtures.map(({ row }) => row.id);
      return { ctx, corpus, decisionIds, fixtures };
    };
    for (const change of [{ projectionEpoch: 20n }, { citationAuthority: 4 }]) {
      test(`restore survives bookkeeping on ${Object.keys(change).join(",")}`, async () => {
        const { ctx, row } = await storedFixture();
        const { runId } = await seal(ctx, [row.id]);
        expect(await runList(ctx, runId, controls)).toBe(0);
        const decision = eq(caseLawDecisions.id, row.id);
        await db
          .update(caseLawDecisions)
          .set({
            ...change,
            updatedAt: sql`${caseLawDecisions.updatedAt}`,
          })
          .where(decision);
        expect(
          await restoreList(ctx, runId, { ...controls, apply: true }),
        ).toBe(0);
        const [after] = await db
          .select()
          .from(caseLawDecisions)
          .where(decision);
        expect(after).toMatchObject(
          "projectionEpoch" in change ? { projectionEpoch: 21n } : change,
        );
      });
    }
    test("case-law-reread-bookkeeping-sequences", async () => {
      await assertProperty(
        "case-law-reread-bookkeeping-sequences",
        fc.property(
          fc.array(
            fc.record({
              citationCount: fc.nat(500),
              citationAuthority: fc.nat(100),
              sourceObservationHash: fc.stringMatching(/^[a-f0-9]{64}$/u),
              sourceObservedAt: fc.date({
                min: new Date(0),
                max: new Date("2030-01-01"),
                noInvalidDate: true,
              }),
            }),
            { minLength: 1, maxLength: 6 },
          ),
          async (writes) => {
            const { ctx, row } = await storedFixture();
            const { runId } = await seal(ctx, [row.id]);
            expect(await runList(ctx, runId, controls)).toBe(0);
            const d = caseLawDecisions;
            const decision = eq(d.id, row.id);
            for (const write of writes) {
              // db-await-in-loop: each commit advances the projection independently.
              await db
                .update(d)
                .set({ ...write, projectionEpoch: sql`${d.projectionEpoch}+1` })
                .where(decision);
            }
            const [current] = await db.select().from(d).where(decision);
            if (!current) {
              panic("Missing replacement");
            }
            expect(
              await restoreList(ctx, runId, { ...controls, apply: true }),
            ).toBe(0);
            const [after] = await db.select().from(d).where(decision);
            expect(after).toEqual(
              expect.objectContaining({
                ...writes.at(-1),
                projectionEpoch: current.projectionEpoch + 1n,
                contentHash: row.contentHash,
              }),
            );
          },
        ),
        { numRuns: 6 },
      );
    });

    const decisions = caseLawDecisions;
    type DecisionId = SafeId<"caseLawDecision">;
    const decisionRow = async (id: DecisionId) =>
      (await db.select().from(decisions).where(eq(decisions.id, id))).at(0) ??
      panic("Missing decision");
    const replaceBatch = async (size: number) => {
      const { ctx, corpus, decisionIds } = await storedBatch(size);
      const worker = { ...ctx, corpus };
      const { runId } = await seal(worker, decisionIds);
      expect(await runList(worker, runId, controls)).toBe(0);
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        changed: size,
      });
      return { runId, decisionIds };
    };

    test("sealing refuses foreign membership and overlapping runs atomically", async () => {
      const other = createSafeId<"caseLawSource">();
      await db
        .insert(caseLawSources)
        .values({ id: other, adapterKey: `other-${other}`, name: "Sbírka" });
      const { row } = await storedFixture();
      const foreign = replacementFixture(other, ingestionDb).row;
      try {
        await insertProjectedFixtureDecisions(db, [foreign]);
        const create = async (...members: DecisionId[]) =>
          await ingestionDb(
            async (tx) =>
              await createSealedRereadRunTx(tx, {
                sourceId,
                parserVersion,
                entries: rereadFixtureEntries(members),
              }),
          );
        expect(await rejectionOf(create(row.id, foreign.id))).toBeInstanceOf(
          TransactionRollbackError,
        );
        const { runId } = await create(row.id);
        expect(String(await rejectionOf(create(row.id)))).toContain(
          "Active run",
        );
        expect(
          await db
            .select({ runId: caseLawRereadRuns.id })
            .from(caseLawRereadRuns)
            .where(eq(caseLawRereadRuns.sourceId, sourceId)),
        ).toEqual([{ runId }]);
      } finally {
        await db.delete(decisions).where(eq(decisions.id, foreign.id));
        await db.delete(caseLawSources).where(eq(caseLawSources.id, other));
      }
    });

    test("report bounds malformed stored classes per member", async () => {
      const { decisionIds } = await storedBatch(3);
      const entries = rereadFixtureEntries(decisionIds);
      const outputs = [
        "invalid",
        JSON.stringify({ diffClasses: 23 }),
        JSON.stringify({
          diffClasses: ["original_aligned", "unrecognized", null],
        }),
      ];
      const { runId } = await ingestionDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion,
            entries: entries.map((entry, i) => ({
              ...entry,
              outputDigest: outputs[i] ?? panic("Missing digest"),
            })),
          }),
      );
      const [a, b, c] = decisionIds;
      if (!a || !b || !c) {
        panic("Missing members");
      }
      expect((await reportList(scopedDb, runId, true)).groups).toMatchObject([
        {
          diffClasses: {
            [a]: ["unknown"],
            [b]: ["unknown"],
            [c]: ["original_aligned", "unknown", "unknown"],
          },
        },
      ]);
    });

    test("replay activation stops a running list but leaves reporting and recovery available", async () => {
      const { ctx, corpus, decisionIds } = await storedBatch(2);
      const worker = { ...ctx, corpus };
      const { runId } = await seal(worker, decisionIds);
      const previous = REPLAY_ENROLMENT["cz-ns"];
      const first = decisionIds.at(0) ?? panic("Missing member");
      const prior = await decisionRow(first);
      let steps = 0;
      try {
        expect(
          await runList(worker, runId, {
            ...controls,
            admitted: async () => {
              if (++steps === 2) {
                Object.assign(REPLAY_ENROLMENT, {
                  "cz-ns": REPLAY_ENROLMENT["cz-nss"],
                });
              }
              return await Promise.resolve(true);
            },
          }),
        ).toBe(1);
        expect(await reportList(scopedDb, runId, true)).toMatchObject({
          changed: 1,
          pending: 1,
          openLeases: 0,
        });
        expect(
          await restoreList(worker, runId, { ...controls, apply: true }),
        ).toBe(0);
        expect((await decisionRow(first)).contentHash).toBe(prior.contentHash);
      } finally {
        Object.assign(REPLAY_ENROLMENT, { "cz-ns": previous });
      }
    });

    test("four reopened mirrors across runs fence even a previously issued lease", async () => {
      const a = await replaceBatch(2);
      const b = await replaceBatch(2);
      const { options, decision, item } = await seed();
      const lease = await claimNext(scopedDb, options.item.runId, 1);
      if (typeof lease !== "object") {
        panic("Missing lease");
      }
      const before = await decision();
      await db
        .update(decisions)
        .set({
          corpusMirrorStatus: "pending",
          contentHash: null,
          textS3Key: null,
          astS3Key: null,
          normalizedS3Key: null,
        })
        .where(inArray(decisions.id, [...a.decisionIds, ...b.decisionIds]));
      for (const batch of [a, b]) {
        expect(
          (await reportList(scopedDb, batch.runId, false)).openMirrors,
        ).toBe(2);
      }
      const blocked = await processStoredDecision(
        { ...options, item: lease },
        contract,
      );
      expect(blocked.isErr()).toBe(true);
      expect(await decision()).toEqual(before);
      expect((await item())?.state).toBe("pending");
      await db
        .update(caseLawRereadItems)
        .set({ leaseUntil: new Date(0) })
        .where(eq(caseLawRereadItems.runId, lease.runId));
      expect(await claimNext(scopedDb, lease.runId, 1)).toBe(1);
      expect((await reportList(scopedDb, lease.runId, false)).stopReason).toBe(
        "mirrors",
      );
    });

    const linkSupplement = async (
      id: DecisionId,
      latestDecisionDate: string,
    ) => {
      const { caseNumber, court, language, documentAst, sourceHash } =
        await decisionRow(id);
      if (!documentAst || !sourceHash) {
        panic("Missing original");
      }
      await db.insert(supplements).values({
        sourceId,
        sourceDocumentId: id,
        decisionId: id,
        latestDecisionDate,
        caseNumber,
        court,
        language,
        documentAst,
        sourceHash,
        mergedSourceHash: sourceHash,
        kind: "reasons",
        judgmentDecisionTypes: ["judgment"],
        metadata: {},
        observedAt: new Date("2026-12-28T12:00:00Z"),
      });
    };
    test("unchanged composition leaves a sealed row untouched", async () => {
      const { id, ctx } = await replacement();
      const before = await decisionRow(id);
      expect(
        await createList(ctx, { decisionIds: [id], stopAfter: 1, apply: true }),
      ).toEqual({ unchanged: 1 });
      const { runId } = await seal(ctx, [id]);
      expect(await runList(ctx, runId, controls)).toBe(0);
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        changed: 0,
        unchanged: 1,
      });
      expect(await decisionRow(id)).toEqual(before);
    });
    test("a supplement outside the sealed payload moves the item without replacing it", async () => {
      const {
        row: { id },
        ctx,
      } = await storedFixture();
      await linkSupplement(id, "2021-06-15");
      const before = await decisionRow(id);
      const { runId } = await seal(ctx, [id]);
      expect(await runList(ctx, runId, controls)).toBe(0);
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        changed: 0,
        moved: 1,
      });
      expect(await decisionRow(id)).toEqual(before);
    });
    const replacement = async (
      order: readonly Writer[] = [],
      metadata?: typeof decisions.$inferSelect.metadata,
      savedCitations = order.includes("derivation") ? [citedNumber] : [],
    ) => {
      const fixture = await storedFixture(
        "",
        order.includes("derivation")
          ? ` Srov. rozhodnutí sp. zn. ${citedNumber}.`
          : "",
      );
      const {
        row: { id },
        ctx,
      } = fixture;
      if (metadata !== undefined) {
        await db
          .update(decisions)
          .set({ metadata })
          .where(eq(decisions.id, id));
      }
      if (order.includes("slug")) {
        await db
          .update(decisions)
          .set({ slug: null })
          .where(eq(decisions.id, id));
      }
      if (savedCitations.length) {
        await db.insert(caseLawCitations).values(
          savedCitations.map((citationText) => ({
            citingDecisionId: id,
            citationText,
            citationKey: citationFixtureKeyOf(citationText),
          })),
        );
      }
      if (order.includes("composition")) {
        // Corrected reasons now predate the judgment, so the checked text can stand alone.
        await linkSupplement(id, "2021-06-14");
      }
      const plan = await prepareReread(ctx, id);
      if (typeof plan === "string") {
        return panic(plan);
      }
      const before = await decisionRow(id);
      const { runId } = await seal(ctx, [id]);
      expect(await runList(ctx, runId, controls)).toBe(0);
      const changed = await decisionRow(id);
      const stamps = new Set([
        "updatedAt",
        "projectionEpoch",
        "contentChangedAt",
        "sourceObservationOrder",
        "parsedInputState",
      ]);
      const kept = (row: typeof before) =>
        Object.fromEntries(
          Object.entries(row).filter(
            ([key]) =>
              isOwnKey(rereadPolicy, key) &&
              rereadPolicy[key].mode === "kept" &&
              !stamps.has(key),
          ),
        );
      expect(kept(changed)).toEqual(kept(before));
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        changed: 1,
      });
      expect(changed.contentHash).not.toBe(before.contentHash);
      return { ...fixture, id, plan, before, runId };
    };
    const retainMetadata = () => {
      // The gate requires every saved key to survive the reader.
      const read = czNsAdapter.reparseStoredRaw ?? panic("Missing parser");
      return spyOn(czNsAdapter, "reparseStoredRaw").mockImplementation(
        async (input) => {
          const parsed = await read(input);
          if (parsed.type === "parsed") {
            Object.assign(parsed.result.metadata, input.metadata);
          }
          return parsed;
        },
      );
    };
    // Undo restores other metadata. The live mark wins in both presence and value.
    for (const fields of [null, {}, { revision: 2 }]) {
      for (const saved of [false, true]) {
        for (const live of [false, true]) {
          test(`undo preserves live mark for fields=${JSON.stringify(fields)} saved=${saved} live=${live}`, async () => {
            const mark = (consecutiveCycles: number) => ({
              [READ_OUTCOME_METADATA_KEY]: {
                type: "unavailable",
                scope: "document",
                cause: { kind: "status", status: 503 },
                consecutiveCycles,
              },
            });
            const reader = retainMetadata();
            try {
              const { id, ctx, runId } = await replacement(
                [],
                saved ? { ...fields, ...mark(1) } : fields,
              );
              const { [READ_OUTCOME_METADATA_KEY]: _previous, ...metadata } =
                (await decisionRow(id)).metadata ?? {};
              await db
                .update(decisions)
                .set({
                  metadata: live ? { ...metadata, ...mark(2) } : metadata,
                })
                .where(eq(decisions.id, id));
              expect(
                await restoreList(ctx, runId, { ...controls, apply: true }),
              ).toBe(0);
              const unmarked = saved ? (fields ?? {}) : fields;
              expect((await decisionRow(id)).metadata).toEqual(
                live ? { ...fields, ...mark(2) } : unmarked,
              );
            } finally {
              reader.mockRestore();
            }
          });
        }
      }
    }

    for (const phase of ["written", "restored"]) {
      test(`checked reread verifies the ${phase} receipt on retry`, async () => {
        const { id, ctx, runId } = await replacement();
        const lines: unknown[] = [];
        const options = {
          ...controls,
          apply: true,
          progress: (value: unknown) => {
            lines.push(value);
          },
        };
        const retry = async () =>
          phase === "written"
            ? await runList(ctx, runId, options)
            : await restoreList(ctx, runId, options);
        expect(await retry()).toBe(0);
        if (phase === "restored") {
          expect(await retry()).toBe(0);
          expect(lines).toContainEqual({ id, reason: "already_restored" });
          expect(
            (await reportList(scopedDb, runId, false)).changedAfterWrite,
          ).toBe(0);
          expect(await runList(ctx, runId, options)).toBe(0);
        }
        await db
          .update(decisions)
          .set({ metadata: { revision: 3 } })
          .where(eq(decisions.id, id));
        expect(await retry()).toBe(1);
        if (phase === "restored") {
          expect(lines).toContainEqual({ id, reason: "changed_after_restore" });
          expect(lines.at(-1)).toMatchObject({ refused: 1 });
          expect(await runList(ctx, runId, options)).toBe(1);
        }
        expect(
          (await reportList(scopedDb, runId, false)).changedAfterWrite,
        ).toBe(1);
        expect(lines.at(-1)).toMatchObject({
          reason: "changed_after_write",
          changedAfterWrite: 1,
        });
        expect((await decisionRow(id)).metadata).toEqual({ revision: 3 });
      });
    }

    for (const boundary of ["store", "command"]) {
      for (const [size, stopAfter] of [
        [201, 200],
        [1, 201],
        [200, 200],
      ] as const) {
        test(`checked reread ${boundary} bounds ${size} ids and stop-after ${stopAfter}`, async () => {
          const { ctx } = await storedFixture();
          const rows = Array.from(
            { length: size },
            () => replacementFixture(sourceId, ingestionDb).row,
          );
          const decisionIds = rows.map(({ id }) => id);
          ids.push(...decisionIds);
          await insertProjectedFixtureDecisions(db, rows);
          const create =
            boundary === "command"
              ? createList(ctx, { decisionIds, stopAfter, apply: false })
              : ingestionDb(
                  async (tx) =>
                    await createSealedRereadRunTx(tx, {
                      sourceId,
                      parserVersion,
                      entries: rereadFixtureEntries(decisionIds),
                      stopAfter,
                    }),
                );
          if (size === 200) {
            expect(await create).toBeDefined();
          } else {
            expect(String(await rejectionOf(create))).toContain("Reread limit");
          }
        });
      }
    }

    type Replacement = Awaited<ReturnType<typeof replacement>>;
    const publish = async (
      { ctx }: Replacement,
      input: Parameters<typeof processDecision>[0]["input"],
    ) => {
      const observationOrder = await allocateSourceObservationOrder({
        scopedDb: ingestionDb,
        sourceId,
        leaseToken: BULK_LOAD_OBSERVATION,
      });
      const result = (
        await processDecision(
          {
            scopedDb: ingestionDb,
            sourceId,
            corpus: ctx.corpus,
            input,
            observationOrder,
            observedAt: new Date("2026-12-28T12:00:00Z"),
          },
          contract,
        )
      ).unwrap();
      expect(result.status).not.toBe(PROCESS_DECISION_STATUS.RETRYABLE);
    };

    for (const field of [
      "fulltext",
      "decisionDate",
      "court",
      "caseNumber",
    ] as const) {
      test(`restore refuses after publication changes ${field}`, async () => {
        const fixture = await replacement();
        const { id, ctx, plan, runId } = fixture;
        const current = await decisionRow(id);
        const third = replacementFixture(
          sourceId,
          ingestionDb,
          "Soud žalobě vyhověl.",
        ).row;
        const change = {
          fulltext: {
            fulltext: third.fulltext ?? panic("Missing publication"),
            documentAst:
              third.documentAst ?? panic("Missing publication structure"),
          },
          decisionDate: { decisionDate: "2021-06-16" },
          court: { court: "Vrchní soud v Praze", courtId: undefined },
          caseNumber: { caseNumber: "26 Cdo 1981/2021" },
        }[field];
        const sourceRaw = JSON.stringify(change);
        const storage = startFakeS3();
        try {
          await publish(
            fixture,
            plainTextIngestionResult({
              ...plan.input,
              ...change,
              sourceRaw,
              sourceRawBytes: undefined,
              sourceRawContentType: "application/json",
              rawHash: sourceFingerprint({ sourceRaw }),
            }),
          );
          const newer = await decisionRow(id);
          expect(newer[field]).not.toEqual(current[field]);
          expect(newer.sourceHash).toBe(sourceFingerprint({ sourceRaw }));
          const events: unknown[] = [];
          expect(
            await restoreList(ctx, runId, {
              ...controls,
              apply: true,
              progress: (value) => {
                events.push(value);
              },
            }),
          ).toBe(1);
          expect(events).toContainEqual({ id, reason: "newer_write" });
          expect(await decisionRow(id)).toEqual(newer);
        } finally {
          storage.stop();
        }
      });
    }

    const writerNames = [
      "slug",
      "trim",
      "analysis",
      "roster",
      "derivation",
      "layout",
      "canary",
      "redistribution",
      "listing",
      "composition",
    ] as const;
    type Writer = (typeof writerNames)[number];
    const supplements = caseLawDecisionSupplements;
    const readOutgoing = async (id: DecisionId) =>
      await db
        .select()
        .from(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, id));
    const writeSlug = async ({ id }: Replacement) => {
      expect((await decisionRow(id)).slug).toBeNull();
      await backfillCaseLawSlugs(scopedDb);
      expect((await decisionRow(id)).slug).toBeTruthy();
    };
    const writeTrim = async ({ id, objects }: Replacement) => {
      const storage = startFakeS3();
      try {
        for (const [key, bytes] of objects) {
          storage.put(
            envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET,
            key,
            bytes,
          );
        }
        const [row] = await db
          .select({
            ...TRIM_ROW_COLUMNS,
            updatedAtToken: timestampCasToken(decisions.updatedAt),
          })
          .from(decisions)
          .where(eq(decisions.id, id));
        if (!row?.fulltext) {
          panic("Missing inline copy");
        }
        const counts = {
          trimmed: 0,
          skipped: 0,
          failed: 0,
          scanned: 1,
          failedIds: [],
        };
        await trimColumnRow({
          row,
          dryRun: false,
          ingestionDb,
          counts,
        });
        expect(counts.trimmed).toBe(1);
        expect((await decisionRow(id)).fulltext).toBeNull();
      } finally {
        storage.stop();
      }
    };
    const writeAnalysis = async ({ id }: Replacement) => {
      expect(
        await createDbAnalysisStore(db).claim({
          decisionId: id,
          observed: null,
          fingerprint: "b".repeat(64),
        }),
      ).not.toBeNull();
      expect((await decisionRow(id)).analysis).not.toBeNull();
    };
    const writeRoster = async ({
      id,
      row: { country, court },
    }: Replacement) => {
      const nameKey = `senat-${id}`;
      const judgeId = createSafeId<"caseLawJudge">();
      await db.insert(caseLawDecisionJudges).values({
        decisionId: id,
        nameKey,
        nameAsPrinted: "předseda senátu",
        position: 1,
        role: "presiding",
      });
      await db.insert(caseLawJudges).values({
        id: judgeId,
        country,
        court,
        nameKey,
        fullName: "předseda senátu",
      });
      const linked = await scopedDb(
        async (tx) =>
          await relinkUnmatchedDecisionJudgesPage(tx, {
            country,
            court,
            after: null,
            size: 100,
          }),
      );
      expect(linked.unwrap().linked).toBeGreaterThan(0);
      expect(
        await db
          .select()
          .from(caseLawDecisionJudges)
          .where(eq(caseLawDecisionJudges.decisionId, id)),
      ).toMatchObject([{ judgeId }]);
    };
    const writeDerivation = async ({ id, plan }: Replacement) => {
      const current = await decisionRow(id);
      const derived = (
        await planStoredDerivations({
          decisionId: id,
          scopedDb: ingestionDb,
          country: current.country,
          identity: plan.input,
          sourceKey: "cz-ns",
          stored: {
            identity: {
              caseNumber: current.caseNumber,
              caseNumberType: plan.input.caseNumberType,
              ecli: current.ecli,
            },
            metadata: current.metadata ?? {},
            sections: current.sections ?? panic("Missing sections"),
            documentAst: current.documentAst,
          },
        })
      ).unwrap();
      expect(await readOutgoing(id)).toHaveLength(1);
      await runExclusiveCitationGraphTransaction(
        ingestionDb,
        async (tx) =>
          await writeStoredDerivationsTx(tx, derived, {
            observedAt: new Date("2026-12-28T12:00:00Z"),
          }),
      );
      expect(await readOutgoing(id)).toMatchObject([
        { citationKey: citationFixtureKeyOf(citedNumber) },
      ]);
      expect((await decisionRow(id)).citationExtractionVersion).toBe(
        CASE_LAW_CITATION_EXTRACTION_VERSION,
      );
    };
    // Earlier fixtures can fill an entire page before this decision.
    const cursorBefore = async (id: DecisionId) => {
      const [previous] = await db
        .select({ id: decisions.id })
        .from(decisions)
        .where(and(eq(decisions.sourceId, sourceId), lt(decisions.id, id)))
        .orderBy(desc(decisions.id))
        .limit(1);
      return previous?.id ?? null;
    };
    const writeLayout = async ({ id, plan }: Replacement) => {
      const storage = startFakeS3();
      try {
        const key = `case-law/raw/${sourceId}/${sourceFingerprint({ sourceRaw: new TextDecoder().decode(plan.original) })}`;
        storage.put(envBase.S3_BUCKET, key, plan.original, "text/html");
        await db
          .update(decisions)
          .set({ sourceRawS3Key: key })
          .where(eq(decisions.id, id));
        await reconcileCaseLawRawLayoutPage({
          scopedDb,
          sourceId,
          cursor: await cursorBefore(id),
          limit: 1,
          mode: RAW_LAYOUT_MODE.APPLY,
          signal: controls.signal,
        });
        expect((await decisionRow(id)).sourceRawS3Key).toBe(
          plan.sourceRawS3Key,
        );
      } finally {
        storage.stop();
      }
    };
    const writeCanary = async ({ id }: Replacement) => {
      const lease =
        (await acquireCaseLawSourceIngestionLease({
          sourceId,
          scopedDb: ingestionDb,
        })) ?? panic("Missing lease");
      try {
        const presence = { notice: "absent", formex: "absent" } as const;
        const stamped = await stampHistoricalPartPresence({
          scopedDb: ingestionDb,
          sourceId,
          leaseToken: lease.leaseToken,
          evidence: [{ candidate: await decisionRow(id), presence }],
        });
        expect(stamped.has(id)).toBe(true);
      } finally {
        await lease.release();
      }
    };
    const writeRedistribution = async ({ id }: Replacement) => {
      const previous = (await decisionRow(id)).sourceRedistribution;
      const [source] = await db
        .update(caseLawSources)
        .set({
          descriptor: {
            license: "restricted",
            attribution: null,
            allowsRedistribution: false,
            allowsDerivedAi: false,
          },
        })
        .where(eq(caseLawSources.id, sourceId))
        .returning({ epoch: caseLawSources.redistributionEpoch });
      const cursor = JSON.stringify({
        sourceId,
        epoch: Number(source?.epoch),
        writers: [],
        after: await cursorBefore(id),
      });
      await scopedDb(
        async (tx) => await mirrorSourceRedistributionStep(tx, cursor, 1),
      );
      expect((await decisionRow(id)).sourceRedistribution).not.toBe(previous);
    };
    const writeListing = async (fixture: Replacement) => {
      const rawHash = sourceFingerprint({ sourceRaw: "Přehled rozhodnutí" });
      await publish(fixture, {
        ...fixture.plan.input,
        documentAst: EMPTY_AST,
        fulltext: undefined,
        sections: undefined,
        observationDetail: OBSERVATION_DETAIL.LISTING_ONLY,
        rawHash,
      });
      expect((await decisionRow(fixture.id)).sourceObservationHash).toBe(
        rawHash,
      );
    };
    const writeComposition = async ({ id }: Replacement) => {
      const next = "d".repeat(64);
      const rows = await db
        .update(supplements)
        .set({ latestDecisionDate: "2021-06-15", sourceHash: next })
        .where(
          and(
            eq(supplements.sourceId, sourceId),
            eq(supplements.sourceDocumentId, id),
          ),
        )
        .returning();
      expect(rows).toMatchObject([{ decisionId: null }]);
      await scopedDb(
        async (tx) =>
          await markSupplementsMerged(tx, {
            sourceId,
            decisionId: id,
            supplements: rows,
          }),
      );
      expect(
        await db
          .select()
          .from(supplements)
          .where(eq(supplements.decisionId, id)),
      ).toMatchObject([{ mergedSourceHash: next }]);
    };
    const writers = {
      slug: writeSlug,
      trim: writeTrim,
      analysis: writeAnalysis,
      roster: writeRoster,
      derivation: writeDerivation,
      layout: writeLayout,
      canary: writeCanary,
      redistribution: writeRedistribution,
      listing: writeListing,
      composition: writeComposition,
    } satisfies Record<Writer, (fixture: Replacement) => Promise<void>>;

    const runWriters = async (order: readonly Writer[]) => {
      const fixture = await replacement(order);
      const { id, before, ctx, runId, plan } = fixture;

      try {
        for (const writer of order) {
          // db-await-in-loop: each writer must observe the preceding commit.
          await writers[writer](fixture);
        }
        const current = await decisionRow(id);
        expect(
          await restoreList(ctx, runId, { ...controls, apply: true }),
        ).toBe(0);
        const after = await decisionRow(id);
        const {
          projectionEpoch,
          sourceObservationOrder,
          updatedAt,
          contentChangedAt,
          parsedInputState,
        } = after;
        const graph = order.includes("derivation");
        const expected = {
          ...before,
          slug: current.slug,
          documentUrl: current.documentUrl,
          sourceUrl: current.sourceUrl,
          sourceObservationHash: current.sourceObservationHash,
          sourceObservedAt: current.sourceObservedAt,
          sourceRedistribution: current.sourceRedistribution,
        };
        expect(after).toEqual({
          ...expected,
          projectionEpoch,
          sourceObservationOrder,
          updatedAt,
          contentChangedAt,
          parsedInputState,
        });
        expect(projectionEpoch).toBeGreaterThan(current.projectionEpoch);
        expect(sourceObservationOrder).toBeGreaterThan(
          current.sourceObservationOrder ?? 0n,
        );
        expect(updatedAt.getTime()).toBeGreaterThanOrEqual(
          current.updatedAt.getTime(),
        );
        expect(contentChangedAt).not.toEqual(current.contentChangedAt);
        expect(parsedInputState).toBe(before.parsedInputState);
        expect(await readPrior(ctx, id, after)).toEqual({
          prior: plan.prior,
          original: plan.original,
        });
        expect(
          await db
            .select()
            .from(caseLawDecisionJudges)
            .where(eq(caseLawDecisionJudges.decisionId, id)),
        ).toHaveLength(0);
        if (order.includes("composition")) {
          expect(
            await db
              .select()
              .from(supplements)
              .where(eq(supplements.decisionId, id)),
          ).toMatchObject([
            { sourceDocumentId: id, mergedSourceHash: before.sourceHash },
          ]);
        }
        if (graph) {
          expect(await readOutgoing(id)).toMatchObject([
            { citationKey: citationFixtureKeyOf(citedNumber) },
          ]);
        }
      } finally {
        if (order.includes("roster")) {
          await db
            .delete(caseLawJudges)
            .where(eq(caseLawJudges.nameKey, `senat-${id}`));
        }
        if (order.includes("redistribution")) {
          await db
            .update(caseLawSources)
            .set({ descriptor: null })
            .where(eq(caseLawSources.id, sourceId));
        }
      }
    };
    test.each(writerNames)(
      "restore after %s",
      async (writer) => await runWriters([writer]),
    );
    // timeout: six independent replacements, each with multiple committed writes and a restore.
    test(
      "case-law-reread-writer-orders",
      async () => {
        await assertProperty(
          "case-law-reread-writer-orders",
          fc.property(
            fc.shuffledSubarray(
              writerNames.filter(
                (name) => name !== "derivation" && name !== "redistribution",
              ),
              { minLength: 2, maxLength: 3 },
            ),
            runWriters,
          ),
          { numRuns: 6 },
        );
      },
      { timeout: 30_000 },
    );
    test("three outstanding leases reserve the source across workers", async () => {
      const { ctx, corpus, decisionIds } = await storedBatch(4);
      const { runId } = await seal({ ...ctx, corpus }, decisionIds);
      const claims = await Promise.all(
        decisionIds.map(
          async () => await claimNext(scopedDb, runId, parserVersion),
        ),
      );
      expect(claims.filter((c) => typeof c === "object")).toHaveLength(3);
      expect(claims).toContain(75);
    });
    test("the third open mirror stops admission even with successes between", async () => {
      const { ctx, corpus, decisionIds } = await storedBatch(8);
      const { runId } = await seal({ ...ctx, corpus }, decisionIds);
      let uploads = 0;
      const worker = {
        ...ctx,
        corpus: {
          ...corpus,
          transfer: {
            ...corpus.transfer,
            writeObjects: async (input) => {
              if (++uploads % 2 === 1) {
                panic("Interrupted mirror");
              }
              return await corpus.transfer.writeObjects(input);
            },
          },
        },
      } satisfies RereadContext;
      expect(await runList(worker, runId, controls)).toBe(1);
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        stopReason: "mirrors",
        openMirrors: 3,
        changed: 5,
        pending: 3,
      });
    });
    test("restore settlement refusal preserves the readable replacement until retry", async () => {
      const {
        ctx,
        row: { id },
      } = await storedFixture();
      const before = await decisionRow(id);
      const original = await readPrior(ctx, id, before);
      expect(original).not.toBeNull();
      const { runId } = await seal(ctx, [id]);
      const uploads: unknown[] = [];
      const worker = {
        ...ctx,
        corpus: {
          ...ctx.corpus,
          transfer: {
            layout: "objects",
            writeObjects: ({ text, sections, ast }) => {
              uploads.push({ fulltext: text, sections, documentAst: ast });
              return panic("Interrupted mirror");
            },
          },
        },
      } satisfies RereadContext;
      expect(await runList(worker, runId, controls)).toBe(75);
      const pending = await decisionRow(id);
      expect(pending.corpusMirrorStatus).toBe("pending");
      expect(uploads).toEqual([
        {
          fulltext: pending.fulltext,
          sections: pending.sections,
          documentAst: pending.documentAst,
        },
      ]);
      expect(pending.fulltext).toBeTruthy();
      expect(pending.documentAst).not.toEqual(before.documentAst);
      const lines: unknown[] = [];
      const apply = async () =>
        await restoreList(ctx, runId, {
          ...controls,
          apply: true,
          progress: (value) => {
            lines.push(value);
          },
        });
      const refusal = spyOn(
        mirror,
        "settleCaseLawCorpusMirrorTx",
      ).mockResolvedValue(false);
      try {
        expect(await apply()).toBe(1);
        expect(refusal).toHaveBeenCalledTimes(1);
        expect(lines).toContainEqual({ id, reason: "technical" });
        expect(await decisionRow(id)).toEqual(pending);
      } finally {
        refusal.mockRestore();
      }
      expect(await apply()).toBe(0);
      expect(lines).toContainEqual({
        id,
        reason: "restored",
        citations: empty,
        reviews: empty,
      });
      const restored = await decisionRow(id);
      expect(restored.corpusMirrorStatus).toBe("settled");
      expect(await readPrior(ctx, id, restored)).toEqual(original);
    });
    const legacyAlias = async (id: DecisionId) => {
      const canonical = await storedFixture();
      await db.transaction(async (tx) => {
        // Model a link predating the retirement trigger.
        await tx.execute(
          sql`alter table case_law_decision_aliases disable trigger case_law_decision_alias_retire`,
        );
        await tx.insert(caseLawDecisionAliases).values({
          retiredDecisionId: id,
          canonicalDecisionId: canonical.row.id,
          pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
        });
        await tx.execute(
          sql`alter table case_law_decision_aliases enable trigger case_law_decision_alias_retire`,
        );
        await tx
          .update(decisions)
          .set({ textWithdrawnAt: sql`now()` })
          .where(eq(decisions.id, canonical.row.id));
      });
      expect((await decisionRow(id)).retiredAt).toBeNull();
    };

    test("an unmarked alias of a withdrawn decision refuses write", async () => {
      const { options, item, decision } = await seed();
      await legacyAlias(options.decisionId);
      const before = await decision();
      (await processStoredDecision(options, contract)).unwrap();
      expect(await item()).toMatchObject({
        state: "refused",
        refusalReason: "alias",
      });
      expect(await decision()).toEqual(before);
    });
    test("an unmarked alias of a withdrawn decision refuses claim", async () => {
      const {
        ctx,
        row: { id },
      } = await storedFixture();
      const { runId } = await seal(ctx, [id]);
      await legacyAlias(id);
      expect(await claimNext(scopedDb, runId, parserVersion)).toBe("retry");
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        refused: { alias: 1 },
      });
      expect(await prepareReread(ctx, id)).toBe("alias");
    });
    test("an unmarked alias of a withdrawn decision refuses settlement", async () => {
      const {
        ctx,
        row: { id },
      } = await storedFixture();
      const { runId } = await seal(ctx, [id]);
      const { transfer } = ctx.corpus;
      const write = transfer.writeObjects;
      transfer.writeObjects = async (input) => {
        const result = await write(input);
        await legacyAlias(id);
        return result;
      };
      expect(await runList(ctx, runId, controls)).toBe(75);
      expect((await decisionRow(id)).corpusMirrorStatus).toBe("pending");
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        aliasMirrors: 1,
      });
    });

    const captureRestore = ({
      ctx,
      runId,
    }: Pick<Replacement, "ctx" | "runId">) => {
      const lines: unknown[] = [];
      const restore = async (apply: boolean) =>
        await restoreList(ctx, runId, {
          ...controls,
          apply,
          progress: (value) => {
            lines.push(value);
          },
        });
      return { lines, restore };
    };
    const empty = { kept: 0, updated: 0, putBack: 0, removed: 0 };
    const seedReview = async (id: DecisionId) => {
      await db.insert(caseLawDecisionReviews).values({
        reviewingDecisionId: id,
        reviewedCaseNumber: "25 A 20/2024",
        reviewedCitationKey: "25a20/2024",
        reviewedDocketFamilyKey: "25 A 20/2024",
        reviewedCourt: (await decisionRow(id)).court,
        outcome: "upheld",
        source: "metadata",
        evidenceClassification: "metadata_only",
        openingEvidence: [],
        parserVersion: 1,
      });
    };
    test("restore keeps the resolver target and row identity", async () => {
      const fixture = await replacement(["derivation"]);
      const { id } = fixture;
      const { row } = replacementFixture(sourceId, ingestionDb);
      ids.push(row.id);
      await insertProjectedFixtureDecisions(db, [
        {
          ...row,
          caseNumber: citedNumber,
          citationKey: citationFixtureKeyOf(citedNumber),
          decisionDate: "2020-01-01",
        },
      ]);
      await resolveCitationBatch(ingestionDb, { after: null, limit: 500 });
      const settled = await readOutgoing(id);
      expect(settled).toMatchObject([
        { citedDecisionId: row.id, resolutionStatus: "resolved" },
      ]);
      const { lines, restore } = captureRestore(fixture);
      expect(await restore(false)).toBe(0);
      expect(lines).toContainEqual({
        id,
        reason: "restored",
        citations: { kept: 1, updated: 0, putBack: 0, removed: 0 },
        reviews: empty,
      });
      expect(await restore(true)).toBe(0);
      expect(await readOutgoing(id)).toEqual(settled);
      expect(await reportList(scopedDb, fixture.runId, false)).toMatchObject({
        removedLinks: 0,
        removedReviews: 0,
      });
    });

    const readReviews = async (id: DecisionId) =>
      await db
        .select()
        .from(caseLawDecisionReviews)
        .where(eq(caseLawDecisionReviews.reviewingDecisionId, id));
    const reread = async ({
      ctx,
      row: { id },
    }: Awaited<ReturnType<typeof storedFixture>>) => {
      const { runId } = await seal(ctx, [id]);
      expect(await runList(ctx, runId, controls)).toBe(0);
      return captureRestore({ ctx, runId });
    };
    const removeOutgoing = async (id: DecisionId) => {
      await db
        .delete(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, id));
      await db
        .delete(caseLawDecisionReviews)
        .where(eq(caseLawDecisionReviews.reviewingDecisionId, id));
    };
    for (const duplicate of [false, true]) {
      test(`restore compares citation ids with equal counts, duplicate=${duplicate}`, async () => {
        const fixture = await replacement([], undefined, [
          citedNumber,
          duplicate ? citedNumber : "7 Cdo 101/2026",
        ]);
        const { id } = fixture;
        const saved = await readOutgoing(id);
        const b = saved.at(1) ?? panic("Missing second citation");
        await db.delete(caseLawCitations).where(eq(caseLawCitations.id, b.id));
        await db
          .insert(caseLawCitations)
          .values({ citingDecisionId: id, citationText: "7 Cdo 102/2026" });
        const { lines, restore } = captureRestore(fixture);
        const expected = {
          id,
          reason: "restored",
          citations: { kept: 1, updated: 0, putBack: 1, removed: 1 },
          reviews: empty,
        };
        expect(await restore(false)).toBe(0);
        expect(lines).toContainEqual(expected);
        lines.length = 0;
        expect(await restore(true)).toBe(0);
        expect(lines).toContainEqual(expected);
        expect(new Set(await readOutgoing(id))).toEqual(new Set(saved));
      });
    }
    for (const [writer, change] of Object.entries({
      classifier: {
        polarityEvidenceWindows: [{ start: 5, end: 9 }],
        polarity: "neutral",
        polaritySource: "llm",
        polarityClassifierVersion: "fixture",
        polarityConfidence: 0.8,
        doctrinalTreatment: "distinguishes",
      },
      backfill: {
        citationKey: citationFixtureKeyOf(citedNumber),
        identifierType: "case-number",
        normalizedIdentifierValue: citedNumber,
      },
    } as const)) {
      test(`restore resets a kept citation after ${writer}`, async () => {
        const fixture = await replacement(["derivation"]);
        const saved = await readOutgoing(fixture.id);
        await db
          .update(caseLawCitations)
          .set(change)
          .where(eq(caseLawCitations.citingDecisionId, fixture.id));
        expect(await readOutgoing(fixture.id)).not.toEqual(saved);
        expect(await captureRestore(fixture).restore(true)).toBe(0);
        expect(await readOutgoing(fixture.id)).toEqual(saved);
        expect(await reportList(scopedDb, fixture.runId, false)).toMatchObject({
          writtenLinks: 1,
        });
      });
    }
    test("restore returns both extraction versions even for empty sets", async () => {
      const fixture = await replacement();
      await db
        .update(decisions)
        .set({
          citationExtractionVersion: 30_000,
          reviewExtractionVersion: 30_000,
        })
        .where(eq(decisions.id, fixture.id));
      expect(await captureRestore(fixture).restore(true)).toBe(0);
      expect(await decisionRow(fixture.id)).toMatchObject({
        citationExtractionVersion: fixture.before.citationExtractionVersion,
        reviewExtractionVersion: fixture.before.reviewExtractionVersion,
      });
    });
    for (const missing of [false, true]) {
      test(`restore folds the key of a citation saved without one, missing=${missing}`, async () => {
        const fixture = await storedFixture();
        const { id } = fixture.row;
        await db.insert(caseLawCitations).values({
          citingDecisionId: id,
          citationText: citedNumber,
          citationKey: citationFixtureKeyOf(citedNumber),
        });
        const folded = await readOutgoing(id);
        await db.transaction(async (tx) => {
          await tx.execute(
            sql`ALTER TABLE case_law_citations DISABLE TRIGGER case_law_citations_identifier_match_key`,
          );
          await tx
            .update(caseLawCitations)
            .set({ identifierMatchKey: null })
            .where(eq(caseLawCitations.citingDecisionId, id));
          await tx.execute(
            sql`ALTER TABLE case_law_citations ENABLE TRIGGER case_law_citations_identifier_match_key`,
          );
        });
        expect(await readOutgoing(id)).not.toEqual(folded);
        const { restore } = await reread(fixture);
        if (missing) {
          await removeOutgoing(id);
        }
        expect(await restore(true)).toBe(0);
        expect(new Set(await readOutgoing(id))).toEqual(new Set(folded));
      });
    }
    test("restore puts back a missing generated review alone", async () => {
      const fixture = await storedFixture();
      const { id } = fixture.row;
      await seedReview(id);
      const saved = await readReviews(id);
      const { restore, lines } = await reread(fixture);
      await removeOutgoing(id);
      expect(await restore(true)).toBe(0);
      expect(await readReviews(id)).toEqual(saved);
      expect(lines.at(0)).toEqual({
        id,
        reason: "restored",
        citations: empty,
        reviews: { ...empty, putBack: 1 },
      });
    });
    test("restore resets replay evidence and distinguishes a dated addition", async () => {
      const fixture = await storedFixture();
      const { id } = fixture.row;
      await seedReview(id);
      const { restore, lines } = await reread(fixture);
      const saved = await readReviews(id);
      const [kept] = await db
        .update(caseLawDecisionReviews)
        .set({ parserVersion: 2 })
        .where(eq(caseLawDecisionReviews.reviewingDecisionId, id))
        .returning();
      if (!kept) {
        panic("Missing review");
      }
      await db
        .insert(caseLawDecisionReviews)
        .values({ ...kept, reviewedDecisionDate: "2020-03-04" });
      expect(await restore(true)).toBe(0);
      expect(await readReviews(id)).toEqual(saved);
      expect(lines.at(0)).toMatchObject({
        reviews: { kept: 1, updated: 1, putBack: 0, removed: 1 },
      });
    });
    for (const change of [
      "erased",
      "alias",
      "retired",
      "deleted",
      "unchanged",
    ] as const) {
      test(`restore checks a saved target: ${change}`, async () => {
        const fixture = await storedFixture();
        const { id } = fixture.row;
        const target = (await storedFixture()).row.id;
        await seedReview(id);
        await db
          .update(caseLawDecisionReviews)
          .set({ reviewedDecisionId: target })
          .where(eq(caseLawDecisionReviews.reviewingDecisionId, id));
        await db.insert(caseLawCitations).values({
          citingDecisionId: id,
          citationText: citedNumber,
          citedDecisionId: target,
          resolutionStatus: "resolved",
          resolutionRuleId: "unique-key",
          resolutionAttemptedAt: sql`now()`,
        });
        const saved = await readOutgoing(id);
        const { restore } = await reread(fixture);
        await removeOutgoing(id);
        switch (change) {
          case "erased":
            await db
              .update(decisions)
              .set(erased)
              .where(eq(decisions.id, target));
            break;
          case "retired":
            await db.insert(caseLawDecisionAliases).values({
              retiredDecisionId: target,
              canonicalDecisionId: (await storedFixture()).row.id,
              pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
            });
            expect((await decisionRow(target)).retiredAt).not.toBeNull();
            break;
          case "alias":
            await legacyAlias(target);
            break;
          case "deleted":
            await db.delete(decisions).where(eq(decisions.id, target));
            break;
          case "unchanged":
            break;
        }
        expect(await restore(true)).toBe(0);
        expect(await readOutgoing(id)).toEqual(
          change === "unchanged"
            ? saved
            : saved.map((row) => ({
                ...row,
                citedDecisionId: null,
                resolutionStatus: "pending",
                resolutionRuleId: null,
                resolutionAttemptedAt: null,
              })),
        );
        expect(await readReviews(id)).toMatchObject([
          { reviewedDecisionId: change === "unchanged" ? target : null },
        ]);
      });
    }
    test("oversized prior state refuses before replacement", async () => {
      const {
        ctx,
        row: { id },
      } = await storedFixture();
      await db.insert(caseLawCitations).values({
        citingDecisionId: id,
        citationText: citedNumber,
        polarityClassifierVersion: "x".repeat(4 * 1024 * 1024),
      });
      const before = await decisionRow(id);
      const { runId } = await seal(ctx, [id]);
      await runList(ctx, runId, controls);
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        changed: 0,
        refused: { snapshot_too_large: 1 },
      });
      expect(await decisionRow(id)).toEqual(before);
    });

    // timeout: compare every table before and after the refused write.
    test("a substituted citation id rolls the whole restore back", async () => {
      const fixture = await replacement(["derivation"]);
      await removeOutgoing(fixture.id);
      const { id } = fixture;
      const { lines, restore } = captureRestore(fixture);
      await db.execute(
        sql`CREATE FUNCTION substitute_citation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.id := gen_random_uuid(); RETURN NEW; END $$`,
      );
      await db.execute(
        sql`CREATE TRIGGER substitute_citation BEFORE INSERT ON case_law_citations FOR EACH ROW EXECUTE FUNCTION substitute_citation()`,
      );
      try {
        const before = await picture();
        expect(await restore(true)).toBe(1);
        expect(lines).toContainEqual({ id, reason: "technical" });
        expect(await picture()).toEqual(before);
      } finally {
        await db.execute(
          sql`DROP TRIGGER substitute_citation ON case_law_citations`,
        );
        await db.execute(sql`DROP FUNCTION substitute_citation()`);
      }
      expect(await restore(true)).toBe(0);
      expect(await readOutgoing(id)).toHaveLength(1);
    });

    const humanReviews = async (id: DecisionId) => {
      const fields = {
        citingDecisionId: id,
        citationKey:
          citationFixtureKeyOf(citedNumber) ?? panic("Missing citation key"),
        origin: "human-review",
        reviewRef: "fixture",
      } as const;
      await db.insert(caseLawCitationReviews).values({
        ...fields,
        id: createSafeId<"caseLawCitationReview">(),
        polarity: "neutral",
      });
      await db.insert(caseLawCitationDoctrineReviews).values({
        ...fields,
        id: createSafeId<"caseLawCitationDoctrineReview">(),
        doctrinalTreatment: "distinguishes",
        evidenceQuote: "Rozdíl.",
      });
    };
    test("restore applies both human reviews before commit", async () => {
      const fixture = await replacement(["derivation"]);
      const { id } = fixture;
      await removeOutgoing(id);
      await humanReviews(id);
      expect(await captureRestore(fixture).restore(true)).toBe(0);
      expect(await readOutgoing(id)).toMatchObject([
        {
          polarity: "neutral",
          polaritySource: "review",
          doctrinalTreatment: "distinguishes",
        },
      ]);
    });

    const laterWrites = [
      "classifier",
      "replay",
      "resolution",
      "retirement",
      "human",
    ] as const;
    const checkOutgoing = async (
      writes: readonly (typeof laterWrites)[number][],
      missing = false,
    ) => {
      const fixture = await storedFixture();
      const { id } = fixture.row;
      const rule = createSafeId<"caseLawPolarityRule">();
      await db.insert(caseLawPolarityRules).values({
        id: rule,
        pattern: rule,
        language: "cs",
        polarity: "positive",
        matchCount: 1,
      });
      await db.insert(caseLawCitations).values({
        citingDecisionId: id,
        citationText: citedNumber,
        citationKey: citationFixtureKeyOf(citedNumber),
        polarityRuleId: rule,
        polarity: "positive",
        polaritySource: "rule",
        polarityEvidenceWindows: [{ start: 1, end: 3 }],
      });
      await seedReview(id);
      const saved = (await readOutgoing(id)).at(0) ?? panic("Missing citation");
      const reviews = await readReviews(id);
      const { restore, lines } = await reread(fixture);
      if (missing) {
        await removeOutgoing(id);
      }
      const update = (values: Partial<typeof saved>) =>
        db
          .update(caseLawCitations)
          .set(values)
          .where(eq(caseLawCitations.id, saved.id));
      const later = {
        classifier: () =>
          update({
            polarity: "neutral",
            polarityRuleId: null,
            polaritySource: "llm",
            polarityEvidenceWindows: [{ start: 6, end: 8 }],
            doctrinalTreatment: "limits",
          }),
        replay: () =>
          db
            .update(caseLawDecisionReviews)
            .set({ parserVersion: 4, reviewedCitationKey: "25a21/2024" })
            .where(eq(caseLawDecisionReviews.reviewingDecisionId, id)),
        resolution: () =>
          update({
            resolutionStatus: "unmatched",
            resolutionAttemptedAt: new Date("2026-12-27T00:00:00Z"),
          }),
        retirement: () =>
          db
            .update(caseLawPolarityRules)
            .set({ source: "retired" })
            .where(eq(caseLawPolarityRules.id, rule)),
        human: async () => await humanReviews(id),
      };
      for (const write of writes) {
        await later[write]();
      }
      const human = writes.includes("human");
      const expected: typeof saved = {
        ...saved,
        ...(writes.includes("resolution")
          ? {
              resolutionStatus: "unmatched",
              resolutionAttemptedAt: new Date("2026-12-27T00:00:00Z"),
            }
          : {}),
        ...(human || writes.includes("retirement")
          ? {
              polarityRuleId: null,
              polarityEvidenceWindows: null,
              polarity: null,
              polaritySource: null,
            }
          : {}),
        ...(human
          ? {
              polarity: "neutral",
              polaritySource: "review",
              doctrinalTreatment: "distinguishes",
            }
          : {}),
      };
      expect(await restore(false)).toBe(0);
      const preview = lines.shift();
      lines.length = 0;
      expect(await restore(true)).toBe(0);
      expect(lines.at(0)).toEqual(preview);
      expect(await readOutgoing(id)).toEqual([expected]);
      expect(await readReviews(id)).toEqual(reviews);
      expect(await restore(true)).toBe(0);
      expect(lines).toContainEqual({ id, reason: "already_restored" });
      expect(await readOutgoing(id)).toEqual([expected]);
      expect(
        await db
          .select({ count: caseLawPolarityRules.matchCount })
          .from(caseLawPolarityRules)
          .where(eq(caseLawPolarityRules.id, rule)),
      ).toEqual([{ count: 1 }]);
    };
    test("restore clears retired verdicts", async () =>
      await checkOutgoing(["retirement"], true));
    // timeout: each generated history commits a replacement, later writes and two restores.
    test(
      "case-law-reread-saved-rows",
      async () => {
        await assertProperty(
          "case-law-reread-saved-rows",
          fc.property(
            fc.shuffledSubarray([...laterWrites], { minLength: 2 }),
            async (writes) => await checkOutgoing(writes),
          ),
          { numRuns: 10 },
        );
      },
      { timeout: 30_000 },
    );

    for (const [name, change, revert] of [
      [
        "required column",
        sql`alter table case_law_citations add column extra integer not null default 1`,
        sql`alter table case_law_citations drop column extra`,
      ],
      [
        "renamed column",
        sql`alter table case_law_decision_reviews rename column opening_evidence to evidence`,
        sql`alter table case_law_decision_reviews rename column evidence to opening_evidence`,
      ],
    ] as const) {
      test(`restore refuses saved format drift: ${name}`, async () => {
        const { ctx, corpus, decisionIds } = await storedBatch(4);
        const context = { ...ctx, corpus };
        const { runId } = await seal(context, decisionIds);
        expect(await runList(context, runId, controls)).toBe(0);
        const { restore, lines } = captureRestore({ ctx: context, runId });
        await db.execute(change);
        try {
          expect(await restore(false)).toBe(1);
          expect(await restore(true)).toBe(1);
          for (const id of decisionIds) {
            const refusal = { id, reason: "saved_format_changed" };
            expect(lines.slice(0, 5)).toContainEqual(refusal);
            expect(lines.slice(5)).toContainEqual(refusal);
          }
        } finally {
          await db.execute(revert);
        }
        expect(await restore(true)).toBe(0);
      });
    }

    test("restore refuses a snapshot without an outgoing format", async () => {
      await db.execute(sql`create function omit_format() returns trigger language plpgsql as $$
        begin new.prior_state := jsonb_set(new.prior_state,'{decisionState}',to_jsonb(((new.prior_state->>'decisionState')::jsonb - 'format')::text)); return new; end $$`);
      await db.execute(
        sql`create trigger omit_format before update of prior_state on case_law_reread_items for each row when (new.prior_state is not null) execute function omit_format()`,
      );
      try {
        const fixture = await replacement();
        const { restore, lines } = captureRestore(fixture);
        expect(await restore(false)).toBe(1);
        expect(await restore(true)).toBe(1);
        expect(lines.at(0)).toEqual({ id: fixture.id, reason: "unreadable" });
        expect(lines.at(2)).toEqual(lines.at(0));
      } finally {
        await db.execute(
          sql`drop trigger omit_format on case_law_reread_items`,
        );
        await db.execute(sql`drop function omit_format()`);
      }
    });

    test("restore rolls back a changed value under the same review key", async () => {
      const fixture = await storedFixture();
      const { id } = fixture.row;
      await seedReview(id);
      const { restore } = await reread(fixture);
      await db
        .update(caseLawDecisionReviews)
        .set({ parserVersion: 2 })
        .where(eq(caseLawDecisionReviews.reviewingDecisionId, id));
      await db.execute(
        sql`create function rewrite_version() returns trigger language plpgsql as $$ begin new.parser_version := 3; return new; end $$`,
      );
      await db.execute(
        sql`create trigger rewrite_version before update on case_law_decision_reviews for each row execute function rewrite_version()`,
      );
      try {
        const before = await decisionRow(id);
        expect(await restore(true)).toBe(1);
        expect(await decisionRow(id)).toEqual(before);
        expect(await readReviews(id)).toMatchObject([{ parserVersion: 2 }]);
      } finally {
        await db.execute(
          sql`drop trigger rewrite_version on case_law_decision_reviews`,
        );
        await db.execute(sql`drop function rewrite_version()`);
      }
      expect(await restore(true)).toBe(0);
      expect(await readReviews(id)).toMatchObject([{ parserVersion: 1 }]);
    });

    test("mirror settlement cannot certify a later edit", async () => {
      const { ctx, row } = await storedFixture();
      const { runId } = await seal(ctx, [row.id]);
      const corpus = {
        ...ctx.corpus,
        transfer: {
          layout: "objects",
          writeObjects: async (input) => {
            const result = await ctx.corpus.transfer.writeObjects(input);
            await db
              .update(caseLawDecisions)
              .set({ metadata: { appeal: { deadline: 5 } } })
              .where(eq(caseLawDecisions.id, row.id));
            return result;
          },
        },
      } satisfies CaseLawCorpusDependencies;
      expect(await runList({ ...ctx, corpus }, runId, controls)).toBe(75);
      const lines: unknown[] = [];
      expect(
        await restoreList(ctx, runId, {
          ...controls,
          apply: true,
          progress: (value) => {
            lines.push(value);
          },
        }),
      ).toBe(1);
      expect(lines.at(0)).toEqual({ id: row.id, reason: "newer_write" });
    });
    for (const size of [1, 3]) {
      test(`unsettled mirrors remain visible after ${size} replacements`, async () => {
        const { ctx, corpus, decisionIds } = await storedBatch(size);
        const worker = { ...ctx, corpus };
        const { runId } = await seal(worker, decisionIds);
        const lines: unknown[] = [];
        const code = await runList(
          {
            ...worker,
            corpus: {
              ...corpus,
              transfer: {
                layout: "objects",
                writeObjects: () => panic("Interrupted mirror"),
              },
            },
          },
          runId,
          {
            ...controls,
            progress: (value) => {
              lines.push(value);
            },
          },
        );
        expect(code).toBe(size === 3 ? 1 : 75);
        expect(lines.at(-1)).toMatchObject({
          changed: size,
          openMirrors: size,
          reason: "mirrors",
          status: size === 3 ? "stopped" : "completed",
        });
        expect(
          await restoreList(worker, runId, { ...controls, apply: true }),
        ).toBe(0);
      });
    }
    test("restore accounts for each distinct selection including absent and unchanged IDs", async () => {
      const { ctx, row: moved } = await storedFixture();
      const absent = createSafeId<"caseLawDecision">();
      const { runId } = await ingestionDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            parserVersion,
            entries: rereadFixtureEntries([moved.id]),
          }),
      );
      expect(await runList(ctx, runId, controls)).toBe(0);
      expect(await reportList(scopedDb, runId, false)).toMatchObject({
        moved: 1,
        attempts: 1,
        stopReason: null,
      });
      const lines: unknown[] = [];
      const options = {
        ...controls,
        apply: true,
        progress: (value: unknown) => {
          lines.push(value);
        },
      };
      expect(
        await restoreList(ctx, runId, {
          ...options,
          selection: [absent, moved.id, absent],
        }),
      ).toBe(1);
      expect(lines).toEqual([
        { id: moved.id, reason: "not_changed" },
        { id: absent, reason: "not_in_run" },
        { processed: 2, refused: 2, reason: "completed" },
      ]);
      expect(await restoreList(ctx, runId, options)).toBe(1);
      const { ctx: nextCtx, row } = await storedFixture();
      const next = await seal(nextCtx, [row.id]);
      expect(await runList(nextCtx, next.runId, controls)).toBe(0);
      expect(
        await restoreList(nextCtx, next.runId, {
          ...options,
          selection: [absent, row.id],
        }),
      ).toBe(1);
      expect(lines.slice(-3)).toEqual([
        { id: absent, reason: "not_in_run" },
        { id: row.id, reason: "restored", citations: empty, reviews: empty },
        { processed: 2, refused: 1, reason: "completed" },
      ]);
    });
    test("cancelled screening leaves no sealed membership", async () => {
      const { ctx, row } = await storedFixture();
      const controller = new AbortController();
      const raw = async () => {
        controller.abort();
        return await ctx.raw();
      };
      const read = async () =>
        await db
          .select({ id: caseLawRereadRuns.id })
          .from(caseLawRereadRuns)
          .where(eq(caseLawRereadRuns.sourceId, sourceId))
          .orderBy(caseLawRereadRuns.id);
      const before = await read();
      expect(
        await rejectionOf(
          createList(
            { ...ctx, raw },
            {
              decisionIds: [row.id],
              stopAfter: 1,
              apply: true,
              signal: controller.signal,
            },
          ),
        ),
      ).toBe(controller.signal.reason);
      expect(await read()).toEqual(before);
    });
    // timeout: seed 100 decisions and commit 20 dual writes.
    test(
      "two runners finish exactly twenty replacements after an interruption",
      async () => {
        const { ctx, corpus, decisionIds, fixtures } = await storedBatch(100);
        const { runId } = await seal({ ...ctx, corpus }, decisionIds, 20);
        const stop = new AbortController();
        const worker = { ...ctx, corpus };
        const raw = async () => {
          stop.abort();
          return await ctx.raw();
        };
        expect(
          await runList({ ...worker, raw }, runId, {
            ...controls,
            signal: stop.signal,
          }),
        ).toBe(75);
        expect(await reportList(scopedDb, runId, false)).toMatchObject({
          changed: 1,
          pending: 99,
        });
        const run = async () => await runList(worker, runId, controls);
        await Promise.all([run(), run()]);
        expect(await run()).toBe(0);
        expect(await reportList(scopedDb, runId, false)).toMatchObject({
          changed: 20,
          pending: 80,
        });
        const rows = await db
          .select({
            id: caseLawDecisions.id,
            hash: caseLawDecisions.contentHash,
          })
          .from(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisionIds));
        const prior = new Map(
          fixtures.map(({ row }) => [row.id, row.contentHash]),
        );
        expect(rows).toHaveLength(100);
        expect(
          rows.filter(({ id, hash }) => prior.get(id) !== hash),
        ).toHaveLength(20);
      },
      { timeout: 60_000 },
    );

    const anchoredAst = v.object({
      blocks: v.tupleWithRest(
        [v.object({ anchorId: v.string() })],
        v.unknown(),
      ),
    });
    // timeout: rereads two decisions and restores them in separate runs.
    test("restore selects only named decisions and a paused list keeps its source", async () => {
      const { ctx, corpus, decisionIds, fixtures } = await storedBatch(3);
      const worker = { ...ctx, corpus };
      const { runId } = await seal(worker, decisionIds, 2);
      const history = await listHistory(ctx);
      expect(await runList(worker, runId, controls)).toBe(0);
      expect((await listHistory(ctx)).changedLast30Days).toBe(
        history.changedLast30Days + 2,
      );
      const [first, second, third] = fixtures;
      if (!first || !second || !third) {
        panic("Missing fixtures");
      }
      expect(
        await rejectionOf(
          createList(third.ctx, {
            apply: true,
            decisionIds: [third.row.id],
            stopAfter: 1,
          }),
        ),
      ).toMatchObject({ message: "Active run" });
      const results: unknown[] = [];
      const selected = {
        ...controls,
        apply: true,
        selection: [first.row.id],
        progress: (value: unknown) => {
          results.push(value);
        },
      };
      const stop = new AbortController();
      stop.abort();
      expect(
        await restoreList(worker, runId, { ...selected, signal: stop.signal }),
      ).toBe(75);
      let clock = 0;
      expect(
        await restoreList(worker, runId, {
          ...selected,
          clock: () => clock,
          admitted: async () => await Promise.resolve(false),
          wait: async () => {
            clock += 600_001;
            await Promise.resolve();
          },
        }),
      ).toBe(75);
      expect(await restoreList(worker, runId, selected)).toBe(0);
      expect(results).toContainEqual({
        id: first.row.id,
        reason: "restored",
        citations: empty,
        reviews: empty,
      });
      const [live] = await db
        .select({ hash: caseLawDecisions.contentHash })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, second.row.id));
      expect(live).toBeDefined();
      expect(live?.hash).not.toBe(second.row.contentHash);

      const handles = { scopedDb, maintenance: scopedDb };
      expect(await stopList(handles, runId, false)).toMatchObject({
        status: "paused",
      });
      expect(await stopList(handles, runId, true)).toMatchObject({
        status: "stopped",
        stopReason: "operator",
      });
      expect((await listHistory(ctx)).blocked).toBeNull();
      // The way back outlives the run, and the source takes a new list.
      expect(
        await restoreList(worker, runId, {
          ...selected,
          selection: [second.row.id],
        }),
      ).toBe(0);
      expect(results).toContainEqual({
        id: second.row.id,
        reason: "restored",
        citations: empty,
        reviews: empty,
      });
      expect(
        await createList(worker, {
          apply: true,
          decisionIds: [third.row.id],
          stopAfter: 1,
        }),
      ).toMatchObject({ eligible: 1 });
    }, 30_000);
    test("reversing two consecutive reader revisions returns the first state", async () => {
      const { ctx, row } = await storedFixture();
      const {
        projectionEpoch: _epoch,
        contentChangedAt: _clock,
        sourceObservationOrder: _order,
        sourceObservedAt: _observed,
        sourceObservationHash: _listing,
        updatedAt: _updated,
        ...columns
      } = getColumns(caseLawDecisions);
      const state = async () =>
        await db
          .select({ value: sql<string>`${currentRowSql(columns)}::text` })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, row.id));
      const original = await state();
      const first = await seal(ctx, [row.id]);
      expect(await runList(ctx, first.runId, controls)).toBe(0);
      const intermediate = await state();
      const read = czNsAdapter.reparseStoredRaw ?? panic("Missing parser");
      const revision = spyOn(
        czNsAdapter,
        "reparseStoredRaw",
      ).mockImplementation(async (input) => {
        const parsed = await read(input);
        if (parsed.type !== "parsed") {
          return parsed;
        }
        const ast = parsed.result.documentAst;
        if (!hasPreparedUsableAst(ast)) {
          return panic("Missing tree");
        }
        const block = ast.blocks.at(0);
        if (block?.type !== "paragraph") {
          return panic("Missing paragraph");
        }
        return {
          ...parsed,
          result: {
            ...parsed.result,
            parserVersion: parserVersion + 1,
            documentAst: {
              ...ast,
              blocks: [{ ...block, anchorId: "published-paragraph" }],
            },
          },
        };
      });
      const apply = { ...controls, apply: true };
      try {
        const second = await seal(ctx, [row.id]);
        expect(await runList(ctx, second.runId, controls)).toBe(0);
        expect(await reportList(scopedDb, second.runId, false)).toMatchObject({
          changed: 1,
        });
        expect(await state()).not.toEqual(intermediate);
        const whole = v.parse(
          v.object({ documentAst: anchoredAst }),
          JSON.parse(intermediate.at(0)?.value ?? panic("Missing decision")),
        ).documentAst.blocks[0].anchorId;
        expect(await restoreList(ctx, first.runId, apply)).toBe(1);
        expect(await restoreList(ctx, second.runId, apply)).toBe(0);
        expect(await state()).toEqual(intermediate);
        const redirects = await db
          .select({
            from: caseLawDecisionAnchorRedirects.fromAnchor,
            to: caseLawDecisionAnchorRedirects.toAnchor,
          })
          .from(caseLawDecisionAnchorRedirects)
          .where(eq(caseLawDecisionAnchorRedirects.decisionId, row.id));
        expect(whole).not.toBe("published-paragraph");
        expect(redirects).toContainEqual({
          from: "published-paragraph",
          to: whole,
        });
      } finally {
        revision.mockRestore();
      }
      expect(await restoreList(ctx, first.runId, apply)).toBe(0);
      expect(await state()).toEqual(original);
    });
    test("a later reread must be restored before its predecessor", async () => {
      const { ctx, row } = await storedFixture();
      const first = await seal(ctx, [row.id]);
      expect(await runList(ctx, first.runId, controls)).toBe(0);
      const sourceRaw = new TextDecoder()
        .decode((await ctx.raw()).unwrap())
        .replaceAll("zamítl.", "zamítla.");
      const sourceHash = sourceFingerprint({ sourceRaw });
      const sourceRawS3Key = row.sourceRawS3Key.replace(
        row.sourceHash,
        () => sourceHash,
      );
      const order = await allocateSourceObservationOrder({
        scopedDb: ingestionDb,
        sourceId,
        leaseToken: BULK_LOAD_OBSERVATION,
      });
      await db
        .update(caseLawDecisions)
        .set({
          sourceHash,
          sourceRawS3Key,
          sourceObservationOrder: order,
          parsedSourceRawS3Key: null,
          parsedSourceHash: null,
          parsedSourceHashVersion: null,
        })
        .where(eq(caseLawDecisions.id, row.id));
      const next = {
        ...ctx,
        raw: async () =>
          await Promise.resolve(Result.ok(new TextEncoder().encode(sourceRaw))),
      };
      const second = await seal(next, [row.id]);
      expect(await runList(next, second.runId, controls)).toBe(0);
      expect((await reportList(scopedDb, second.runId, false)).changed).toBe(1);
      const results: unknown[] = [];
      const apply = {
        ...controls,
        apply: true,
        progress: (value: unknown) => {
          results.push(value);
        },
      };
      expect(await restoreList(ctx, first.runId, apply)).toBe(1);
      expect(results).toContainEqual({ id: row.id, reason: "later_reread" });
      expect(await restoreList(next, second.runId, apply)).toBe(0);
      // The independent change of original between the two runs still wins.
      expect(await restoreList(ctx, first.runId, apply)).toBe(1);
      expect(results).toContainEqual({ id: row.id, reason: "newer_write" });
    });
    test("costs retained only in the prior fulltext exclude the decision", async () => {
      const { row, ctx } = await storedFixture(" Náklady činí 5 000 Kč.");
      expect(
        await prepareReread(ctx, row.id).then((plan) =>
          typeof plan === "string" ? plan : plan.gate.type,
        ),
      ).toBe("prior_text_disagrees");
    });
    // Each entry names the only columns omitted from the second comparison.
    // Append-only changes and redirects are compared as exact deltas.
    const durable = {
      // The ledger and source clock retain the completed work.
      case_law_reread_items:
        "attempts completed_at prior_ast_s3_key prior_expires_at prior_normalized_s3_key prior_state prior_text_s3_key settle_no state",
      case_law_reread_runs: "settled_count status",
      case_law_sources: "observation_order",
      // Neither stale writers nor stale index jobs may regain ownership.
      case_law_decisions:
        "source_observation_order content_changed_at projection_epoch source_observed_at source_observation_hash updated_at",
      corpus_index_projection_states: "desired_at desired_epoch updated_at",
      // The population trigger timestamps its recount even if totals agree.
      case_law_population_projections: "updated_at",
    };
    const forward = {
      ...durable,
      // The parser replaces the payload, provenance and source description.
      case_law_decisions: `${durable.case_law_decisions} ast_s3_key content_hash document_ast document_url fulltext fulltext_bytes metadata normalized_s3_key parsed_input_state parsed_source_hash parsed_source_hash_version parsed_source_raw_s3_key parser_version sections shared_text_rule_epoch shared_text_rule_evidence shared_text_rule_versions source_observation_hash source_observed_at source_url text_s3_key updated_at`,
      corpus_index_projection_states: `${durable.corpus_index_projection_states} desired_fingerprint`,
    };
    const picture = async () => {
      const tables = await db
        .select({ name: sql<string>`tablename` })
        .from(sql`pg_tables`)
        .where(sql`schemaname='public'`);
      const snapshot = {
        all: new Map<string, string[]>(),
        forward: new Map<string, string[]>(),
        durable: new Map<string, string[]>(),
      };
      for (const { name } of tables) {
        // Keep microseconds and 64-bit values in PostgreSQL's representation.
        const omit = (allowed: Record<string, string>) =>
          sql<string>`(to_jsonb(t)-string_to_array(${allowed[name] ?? ""}::text,' '))::text`;
        // db-await-in-loop: one isolated test database, every table including future ones.
        const rows = await db
          .select({
            all: sql<string>`to_jsonb(t)::text`,
            forward: omit(forward),
            durable: omit(durable),
          })
          .from(sql`${sql.identifier(name)} t`);
        for (const view of ["all", "forward", "durable"] as const) {
          snapshot[view].set(name, rows.map((row) => row[view]).toSorted());
        }
      }
      return snapshot;
    };
    // timeout: compare every public table over four complete snapshots.
    test("schema picture bounds every reread and restore write", async () => {
      const { row, ctx } = await storedFixture();
      await db.insert(caseLawDecisionJudges).values({
        decisionId: row.id,
        nameAsPrinted: "předseda senátu",
        nameKey: "predseda",
        role: "presiding",
        position: 1,
      });
      await db.insert(caseLawDecisionIdentifiers).values({
        decisionId: row.id,
        type: row.caseNumberType,
        value: row.caseNumber,
        normalizedValue: row.caseNumber,
      });
      await seedReview(row.id);
      await db.insert(caseLawCitations).values({
        citingDecisionId: row.id,
        citationText: citedNumber,
        doctrinalTreatment: "distinguishes",
      });
      const { runId } = await seal(ctx, [row.id]);
      const before = await picture();
      expect(await runList(ctx, runId, controls)).toBe(0);
      const changed = await picture();
      await removeOutgoing(row.id);
      await scopedDb(
        async (tx) =>
          await replaceDecisionJudges(tx, { decisionId: row.id, judges: [] }),
      );
      expect(
        await db
          .select()
          .from(caseLawDecisionJudges)
          .where(eq(caseLawDecisionJudges.decisionId, row.id)),
      ).toHaveLength(0);
      const results: unknown[] = [];
      const restore = async (apply: boolean) =>
        await restoreList(ctx, runId, {
          ...controls,
          apply,
          progress: (value) => {
            results.push(value);
          },
        });
      expect(await restore(false)).toBe(0);
      expect(await restore(true)).toBe(0);
      expect(results).toContainEqual({
        id: row.id,
        reason: "restored",
        citations: { ...empty, putBack: 1 },
        reviews: { ...empty, putBack: 1 },
      });
      const restored = await picture();
      expect(await restore(true)).toBe(0);
      expect(await picture()).toEqual(restored);
      const parseRow = (text: string) =>
        v.parse(v.record(v.string(), v.unknown()), JSON.parse(text));
      const records = (snapshot: typeof before, table: string) =>
        (snapshot.all.get(table) ?? panic("Missing table")).map(parseRow);
      const decision = (snapshot: typeof before) =>
        v.parse(
          v.object({
            projection_epoch: v.number(),
            ast_s3_key: v.string(),
            normalized_s3_key: v.string(),
            text_s3_key: v.string(),
            source_document_id: v.string(),
            document_ast: anchoredAst,
          }),
          records(snapshot, "case_law_decisions").find(
            (r) => r["id"] === row.id,
          ),
        );
      const job = (snapshot: typeof before) =>
        records(snapshot, "corpus_index_projection_states").filter(
          (r) => r["entity_id"] === row.id,
        );
      const fingerprint = (snapshot: typeof before) =>
        (job(snapshot).at(0) ?? panic("Missing projection"))[
          "desired_fingerprint"
        ];
      expect(job(restored)).toMatchObject([
        {
          desired_epoch: decision(before).projection_epoch + 2,
          desired_action: "upsert",
          desired_fingerprint: fingerprint(before),
        },
      ]);
      expect(fingerprint(changed)).not.toBe(fingerprint(before));
      for (const [a, b, undo] of [
        [before, changed, false],
        [changed, restored, true],
      ] as const) {
        // Append-only deltas must preserve every earlier row byte for byte.
        const additions = (name: string) => {
          const old = new Set(a.all.get(name));
          const all = b.all.get(name) ?? panic("Missing table");
          const added = all.filter((value) => !old.has(value));
          expect(all.length).toBe(old.size + added.length);
          for (const snapshot of [before, changed, restored]) {
            snapshot.forward.delete(name);
            snapshot.durable.delete(name);
          }
          return added.map(parseRow);
        };
        expect(additions("system_audit_runs")).toEqual([
          {
            id: expect.any(String),
            created_at: expect.any(String),
            actor: "system:case-law-reread",
            subject: expect.stringMatching(
              new RegExp(`^${runId}/[0-9a-f]{64}$`, "u"),
            ),
            counts: {
              written: Number(!undo),
              restored: Number(undo),
              removedLinks: 0,
              removedReviews: 0,
              writtenLinks: Number(undo),
              writtenReviews: Number(undo),
            },
            changed_ids: [row.id],
          },
        ]);
        const old = decision(a);
        const copies = additions("case_law_dropped_copies");
        expect(copies).toHaveLength(3);
        for (const [kind, address] of [
          ["ast", old.ast_s3_key],
          ["sections", old.normalized_s3_key],
          ["text", old.text_s3_key],
        ]) {
          expect(copies).toContainEqual({
            id: expect.any(Number),
            kind,
            address,
            decision_id: row.id,
            source_id: sourceId,
            source_document_id: old.source_document_id,
            attempt_count: 0,
            host_source_id: null,
            next_attempt_at: null,
            owed_since: null,
          });
        }
        // A forward clock uses the deduplicated touch queue in both directions.
        expect(additions("case_law_sitemap_changes")).toEqual([]);
        expect(additions("case_law_sitemap_touches")).toEqual(
          undo ? [] : [{ id: expect.any(Number), decision_id: row.id }],
        );
        expect(additions("corpus_index_projection_revisions")).toEqual([
          {
            created_at: expect.any(String),
            family: "case_law",
            generation: "case_law_v10",
            revision: expect.any(Number),
            transaction_id: expect.any(Number),
          },
        ]);
        const redirects = "case_law_decision_anchor_redirects";
        const unrelated = records(before, redirects);
        expect(records(b, redirects)).toEqual(
          expect.arrayContaining(unrelated),
        );
        expect(
          records(b, redirects).filter(
            (r) =>
              !unrelated.some(
                (prior) =>
                  prior["decision_id"] === r["decision_id"] &&
                  prior["from_anchor"] === r["from_anchor"],
              ),
          ),
        ).toEqual([
          {
            created_at: expect.any(String),
            decision_id: row.id,
            from_anchor: old.document_ast.blocks[0].anchorId,
            to_anchor: null,
          },
        ]);
        expect(records(b, redirects)).toHaveLength(unrelated.length + 1);
        b.forward.delete(redirects);
        b.durable.delete(redirects);
        before.forward.delete(redirects);
        before.durable.delete(redirects);
      }
      expect(
        await scopedDb(async (tx) => [
          await isCorpusObjectInUseTx(tx, row.textS3Key),
          await isCorpusObjectInUseTx(tx, row.normalizedS3Key),
          await isCorpusObjectInUseTx(tx, row.astS3Key),
        ]),
      ).toEqual([true, true, true]);
      for (const [actual, expected] of [
        [changed.forward, before.forward],
        [restored.durable, before.durable],
      ] as const) {
        expect(actual.size).toBe(expected.size);
        for (const [table, rows] of expected) {
          expect(actual.get(table), table).toEqual(rows);
        }
      }
    }, 60_000);
    test("restore the complete decision and its objects from a kept snapshot", async () => {
      const { row, ctx } = await storedFixture();
      const d = caseLawDecisions;
      const match = eq(d.id, row.id);
      await db
        .update(d)
        .set({
          parsedSourceHash: d.sourceHash,
          parsedSourceHashVersion: 1,
          parsedSourceRawS3Key: d.sourceRawS3Key,
        })
        .where(match);
      // Projection epochs fence index workers and cannot move backwards.
      const {
        projectionEpoch,
        contentChangedAt,
        sourceObservationOrder: _order,
        sourceObservedAt: _observed,
        sourceObservationHash: _listing,
        updatedAt: _updated,
        ...columns
      } = getColumns(caseLawDecisions);
      const read = async () => {
        const [record] = await db
          .select({
            epoch: projectionEpoch,
            contentChangedAt,
            state: sql<string>`${currentRowSql(columns)}::text`,
            textS3Key: caseLawDecisions.textS3Key,
            normalizedS3Key: caseLawDecisions.normalizedS3Key,
            astS3Key: caseLawDecisions.astS3Key,
            contentHash: caseLawDecisions.contentHash,
            sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, row.id));
        if (!record) {
          return panic("Missing decision");
        }
        const objects = await readPrior(ctx, row.id, record);
        if (!objects) {
          return panic("Missing objects");
        }
        return {
          epoch: record.epoch,
          changed: record.contentChangedAt,
          state: record.state,
          original: objects.original,
          corpus: objects.prior,
        };
      };
      const before = await read();
      const { runId } = await seal(ctx, [row.id]);
      expect(await runList(ctx, runId, controls)).toBe(0);
      expect((await read()).corpus).not.toEqual(before.corpus);
      const claim = await createDbAnalysisStore(db).claim({
        decisionId: row.id,
        observed: null,
        fingerprint: "f".repeat(64),
      });
      expect(claim).not.toBeNull();
      await db.update(d).set({ sourceDocumentId: row.id }).where(match);
      expect(await restoreList(ctx, runId, { ...controls, apply: true })).toBe(
        0,
      );
      // Restoring different content fires the content-change timestamp trigger.
      const restored = await read();
      expect(restored.changed?.getTime()).toBeGreaterThan(
        before.changed?.getTime() ?? panic("Missing content clock"),
      );
      expect(restored).toEqual({
        ...before,
        epoch: before.epoch + 2n,
        changed: restored.changed,
      });
    });

    test("stored pages drive replacement without any outgoing request", async () => {
      const { row, ctx } = await storedFixture();
      const { runId } = await seal(ctx, [row.id]);
      const jobs = async () =>
        await db
          .select({ epoch: queue.desiredEpoch, action: queue.desiredAction })
          .from(queue)
          .where(eq(queue.entityId, row.id));
      const [before] = await jobs();
      const headnote = {
        decisionId: row.id,
        massimaId: "1",
        payload: { text: "Abstract" },
      };
      await db.insert(caseLawDecisionMassime).values(headnote);
      const citation = {
        citingDecisionId: row.id,
        citationText: "7 Cdo 100/2026",
      };
      await db.insert(caseLawCitations).values(citation);
      let outgoing = 0;
      await withTestFetchInterceptor(
        () => {
          outgoing++;
          return panic("Unexpected request");
        },
        async () => {
          expect(await runList(ctx, runId, controls)).toBe(0);
          expect(await runList(ctx, runId, controls)).toBe(0);
          expect(await reportList(scopedDb, runId, false)).toMatchObject({
            changed: 1,
          });
          expect(await jobs()).toEqual([
            {
              epoch: (before ?? panic("Missing projection")).epoch + 1n,
              action: "upsert",
            },
          ]);
          expect(
            await db
              .select({ payload: caseLawDecisionMassime.payload })
              .from(caseLawDecisionMassime)
              .where(eq(caseLawDecisionMassime.decisionId, row.id)),
          ).toEqual([{ payload: { text: "Abstract" } }]);
          expect(
            await db
              .select({ text: caseLawCitations.citationText })
              .from(caseLawCitations)
              .where(eq(caseLawCitations.citingDecisionId, row.id)),
          ).toEqual([{ text: "7 Cdo 100/2026" }]);
          const changed = await jobs();
          expect(
            await db
              .select({ version: caseLawDecisions.citationExtractionVersion })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, row.id)),
          ).toEqual([{ version: CASE_LAW_CITATION_EXTRACTION_VERSION - 1 }]);
          expect(
            await createList(ctx, {
              decisionIds: [row.id],
              stopAfter: 1,
              apply: true,
            }),
          ).toEqual({ unchanged: 1 });
          expect(await jobs()).toEqual(changed);
          for await (const entry of restoreCheck({ ...ctx, scopedDb }, runId)) {
            expect(entry.readable).toBe(true);
          }
        },
      );
      expect(outgoing).toBe(0);
    });

    for (const settlement of ["commit", "rollback"] as const) {
      test(`replacement sets a 30-day deadline and protects all prior keys through mirror ${settlement} and collection`, async () => {
        const { options, item, decision, row } = await seed();
        const storage = startFakeS3();
        try {
          const owner = { documentId: row.id, jurisdiction: row.country };
          const priorKeys = [row.textS3Key, row.normalizedS3Key, row.astS3Key];
          const next = corpusKeys({
            ...owner,
            contentHash: options.gate.preconditions.newDoc.contentHash,
          });
          const nextKeys = [next.textKey, next.sectionsKey, next.astKey];
          const present = (key: string) =>
            [...storage.objects.keys()].some((path) =>
              path.endsWith(`/${key}`),
            );
          (
            await writeCorpusDocument({
              ...owner,
              ...options.prior,
              stored: null,
            })
          ).unwrap();
          expect(priorKeys.every(present)).toBe(true);

          let uploaded = false;
          let interrupted = false;
          const mirrorDb: ScopedDb = async (write) =>
            await ingestionDb(async (tx) => {
              const value = await write(tx);
              // Lose the settlement transaction after the PUTs have landed.
              if (settlement === "rollback" && uploaded && !interrupted) {
                interrupted = true;
                tx.rollback();
              }
              return value;
            });
          const result = (
            await processStoredDecision(
              {
                ...options,
                scopedDb: mirrorDb,
                corpus: {
                  ...options.corpus,
                  mode: "dual-write",
                  transfer: {
                    layout: "objects",
                    writeObjects: async (payload, policy) => {
                      const transfer = await writeCorpusDocument(
                        payload,
                        policy,
                      );
                      uploaded = nextKeys.every(present);
                      return transfer;
                    },
                  },
                },
              },
              contract,
            )
          ).unwrap();
          expect(uploaded).toBe(true);
          expect(interrupted).toBe(settlement === "rollback");
          const stored = await decision();
          const recorded = await item();
          expect(recorded?.state).toBe("done");
          expect(recorded?.priorSnapshot).toMatchObject({
            textS3Key: row.textS3Key,
            normalizedS3Key: row.normalizedS3Key,
            astS3Key: row.astS3Key,
            contentHash: row.contentHash,
          });
          const [deadline] = await db
            .select({
              correct: sql<boolean>`${caseLawRereadItems.priorExpiresAt} - ${caseLawRereadItems.completedAt} = interval '30 days'`,
            })
            .from(caseLawRereadItems)
            .where(eq(caseLawRereadItems.runId, options.item.runId));
          expect(deadline?.correct).toBe(true);
          const intents = async () =>
            await db
              .select()
              .from(caseLawCorpusUploadIntents)
              .where(eq(caseLawCorpusUploadIntents.decisionId, row.id));
          if (settlement === "commit") {
            expect(result.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
            expect(stored).toMatchObject({
              corpusMirrorStatus: "settled",
              textS3Key: next.textKey,
              normalizedS3Key: next.sectionsKey,
              astS3Key: next.astKey,
              contentHash: options.gate.preconditions.newDoc.contentHash,
            });
          } else {
            expect(result).toMatchObject({
              status: PROCESS_DECISION_STATUS.RETRYABLE,
              reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
            });
            expect(stored?.corpusMirrorStatus).toBe("pending");
            expect(stored?.fulltext).toBe(options.input.fulltext);
            expect(await intents()).toContainEqual(
              expect.objectContaining({
                textS3Key: next.textKey,
                status: "cleanup",
              }),
            );
            // Abandoned transfers remain reserved until their lease ends.
            await db
              .update(caseLawCorpusUploadIntents)
              .set({
                leaseExpiresAt: sql`now() - interval '1 hour'`,
                nextCleanupAt: sql`now() - interval '1 hour'`,
              })
              .where(eq(caseLawCorpusUploadIntents.decisionId, row.id));
          }

          // A stale upload of the displaced version becomes collectible
          // while only the reread item still references its three objects.
          await db.insert(caseLawCorpusUploadIntents).values({
            id: createSafeId<"caseLawCorpusUploadIntent">(),
            decisionId: row.id,
            textS3Key: row.textS3Key,
            normalizedS3Key: row.normalizedS3Key,
            astS3Key: row.astS3Key,
            status: "cleanup",
            leaseExpiresAt: sql`now() - interval '1 hour'`,
            nextCleanupAt: sql`now() - interval '1 hour'`,
          });
          await reconcileCaseLawCorpusUploadIntents({
            scopedDb,
            limit: 10,
            signal: new AbortController().signal,
          });
          expect(await intents()).toEqual([]);
          expect(priorKeys.every(present)).toBe(true);
          expect(nextKeys.map(present)).toEqual(
            nextKeys.map(() => settlement === "commit"),
          );
          expect((await item())?.priorSnapshot).toEqual(
            recorded?.priorSnapshot,
          );
          const held = await scopedDb(async (tx) => [
            await isCorpusObjectInUseTx(tx, row.textS3Key),
            await isCorpusObjectInUseTx(tx, row.normalizedS3Key),
            await isCorpusObjectInUseTx(tx, row.astS3Key),
          ]);
          expect(held).toEqual([true, true, true]);
        } finally {
          storage.stop();
        }
      });
    }

    const erased = {
      redactedAt: sql`now()`,
      fulltext: null,
      sections: null,
      documentAst: null,
      contentHash: null,
      sourceRaw: null,
      analysis: null,
    };
    for (const reason of [
      "erased",
      "withdrawn",
      "alias",
      "legacy_alias",
      "newer_write",
    ] as const) {
      // timeout: compare all tables around a refused restore.
      test(`restore rechecks ${reason} after preview`, async () => {
        const { row, ctx } = await storedFixture();
        const { runId } = await seal(ctx, [row.id]);
        expect(await runList(ctx, runId, controls)).toBe(0);
        const results: unknown[] = [];
        const restore = async (apply: boolean) =>
          await restoreList(ctx, runId, {
            ...controls,
            apply,
            selection: [row.id],
            progress: (value) => {
              results.push(value);
            },
          });
        expect(await restore(false)).toBe(0);
        expect(results).toContainEqual({
          id: row.id,
          reason: "restored",
          citations: empty,
          reviews: empty,
        });
        if (reason === "legacy_alias") {
          await legacyAlias(row.id);
        } else if (reason === "alias") {
          const canonical = await storedFixture();
          await db.insert(caseLawDecisionAliases).values({
            retiredDecisionId: row.id,
            canonicalDecisionId: canonical.row.id,
            pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
          });
        } else {
          const writes = {
            erased,
            withdrawn: { textWithdrawnAt: sql`now()` },
            newer_write: { metadata: { appeal: { deadline: 5 } } },
          };
          await db
            .update(caseLawDecisions)
            .set(writes[reason])
            .where(eq(caseLawDecisions.id, row.id));
        }
        const before = await picture();
        expect(await restore(true)).toBe(1);
        expect(results).toContainEqual({
          id: row.id,
          reason: reason === "legacy_alias" ? "alias" : reason,
        });
        expect(await picture()).toEqual(before);
      }, 60_000);
    }
    for (const change of [
      "erased",
      "withdrawn",
      "metadata",
      "readerUrl",
    ] as const) {
      test(`runner never overwrites a decision changed during object reads (${change})`, async () => {
        const { row, ctx } = await storedFixture();
        const { runId } = await seal(ctx, [row.id]);
        const select = async () =>
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, row.id));
        let winner: Awaited<ReturnType<typeof select>> | undefined;
        const raw = async () => {
          const updates = {
            erased,
            withdrawn: { textWithdrawnAt: sql`now()` },
            metadata: { metadata: { appeal: { deadline: 5 } } },
            readerUrl: { documentUrl: "https://example.invalid/revised" },
          };
          await db
            .update(caseLawDecisions)
            .set(updates[change])
            .where(eq(caseLawDecisions.id, row.id));
          winner = await select();
          return await ctx.raw();
        };
        expect(await runList({ ...ctx, raw }, runId, controls)).toBe(0);
        expect(winner).toBeDefined();
        expect(await select()).toEqual(
          winner ?? panic("Missing competing write"),
        );
        expect(await reportList(scopedDb, runId, false)).toMatchObject({
          moved: 1,
        });
      });
    }
    for (const reason of ["erased", "withdrawn"] as const) {
      test(`a completed replacement releases its entire prior row when ${reason}`, async () => {
        const { options, item } = await seed();
        await seedReview(options.decisionId);
        await db.insert(caseLawCitations).values({
          citingDecisionId: options.decisionId,
          citationText: citedNumber,
        });
        (await processStoredDecision(options, contract)).unwrap();
        const prior = (await item())?.priorSnapshot ?? panic("Missing prior");
        expect(JSON.parse(prior.decisionState)).toMatchObject({
          citations: [{ citation_text: citedNumber }],
          reviews: [{ reviewing_decision_id: options.decisionId }],
        });
        await db
          .update(caseLawDecisions)
          .set(reason === "erased" ? erased : { textWithdrawnAt: sql`now()` })
          .where(eq(caseLawDecisions.id, options.decisionId));
        expect(await item()).toMatchObject({
          priorSnapshot: null,
          priorTextS3Key: null,
          priorNormalizedS3Key: null,
          priorAstS3Key: null,
          priorClearReason: reason,
        });
      });
    }

    test("an item settlement that matches no row rolls the preceding decision update back", async () => {
      const { options, item, decision } = await seed();
      await scopedDb(
        async (tx) =>
          await settleReplacementTx(tx, options.item, { state: "unchanged" }),
      );
      const before = await decision();
      const error = await rejectionOf(
        scopedDb(async (tx) => {
          const updated = await tx
            .update(caseLawDecisions)
            .set({ metadata: { revision: 3 } })
            .where(eq(caseLawDecisions.id, options.decisionId))
            .returning({ id: caseLawDecisions.id });
          expect(updated).toHaveLength(1);
          await settleReplacementTx(tx, options.item, { state: "moved" });
        }),
      );
      expect(error).toBeInstanceOf(TransactionRollbackError);
      expect(await decision()).toEqual(before);
      expect((await item())?.state).toBe("unchanged");
    });

    test("two plans ready for the same item commit one decision and its matching prior state", async () => {
      const { options, item, decision } = await seed();
      const ready = Promise.withResolvers<undefined>();
      let arrivals = 0;
      const graphTurn: GraphTurn = async (write) => {
        arrivals++;
        if (arrivals === 2) {
          ready.resolve(undefined);
        }
        await ready.promise;
        return await write();
      };
      const workers = await Promise.all(
        [20n, 21n].map(
          async (observationOrder) =>
            await processStoredDecision(
              { ...options, observationOrder, graphTurn },
              contract,
            ),
        ),
      );
      for (const worker of workers) {
        worker.unwrap();
      }
      expect(arrivals).toBe(2);
      const stored = await decision();
      const recorded = await item();
      expect(stored?.fulltext).toBe(options.input.fulltext);
      expect(recorded?.state).toBe("done");
      expect(recorded?.priorSnapshot?.observationOrder).toBe("10");
      expect(recorded?.priorSnapshot?.newObservationOrder).toBe(
        stored?.sourceObservationOrder?.toString(),
      );
    });

    for (const change of [
      "settled",
      "metadata",
      "identity",
      "hash",
      "withdrawn",
      "erased",
    ] as const) {
      test(`a competing ${change} change after planning survives admission`, async () => {
        const { options, item, decision } = await seed();
        let winner: Awaited<ReturnType<typeof decision>>;
        const graphTurn: GraphTurn = async (write) => {
          if (change === "settled") {
            expect(
              await scopedDb(
                async (tx) =>
                  await settleRereadItemTx(tx, {
                    ...options.item,
                    outcome: {
                      state: "refused",
                      refusalReason: "original_text_mismatch",
                    },
                  }),
              ),
            ).toBe(true);
          } else {
            const update = () => {
              switch (change) {
                case "metadata":
                  return { metadata: { appeal: { deadline: 5 } } };
                case "identity":
                  return { decisionType: "usnesení" };
                case "hash":
                  return {
                    sourceHash: "a".repeat(64),
                    sourceObservationOrder: 11n,
                  };
                case "withdrawn":
                  return { textWithdrawnAt: sql`now()` };
                case "erased":
                  return erased;
                default:
                  change satisfies never;
                  return panic("Unknown competing write");
              }
            };
            await db
              .update(caseLawDecisions)
              .set(update())
              .where(eq(caseLawDecisions.id, options.decisionId));
          }
          winner = await decision();
          return await write();
        };
        (
          await processStoredDecision({ ...options, graphTurn }, contract)
        ).unwrap();
        expect(winner).toBeDefined();
        expect(await decision()).toEqual(winner);
        const recorded = await item();
        expect(recorded?.state).toBe(
          change === "settled" ? "refused" : "moved",
        );
        expect(recorded?.priorSnapshot).toBeNull();
      });
    }
  });
}
