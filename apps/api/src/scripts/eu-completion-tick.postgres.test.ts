import { panic, Result } from "better-result";
import { describe, expect, mock, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { fetchPublisher } from "@stll/case-law-adapters/retry";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  listingIdentityKey,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { parseFormexBibliography } from "@stll/case-law-parsers/eu-ecj-formex-bibliography";
import { parseEcjNotice } from "@stll/case-law-parsers/eu-ecj-notice";
import { createHeavyWorkSlot } from "@stll/db-load-gate/slot";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex as legacySha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisionAliases,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawReconciliationItems,
  caseLawSources,
  databaseBackfillStates,
  euCompletionApprovals,
  euCompletionControls,
  euCompletionReceipts,
  euCompletionRequestHours,
} from "@/api/db/schema";
import {
  createIngestionDb,
  createReceiptedIngestionDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { envDbLoadGate } from "@/api/env-db-load-gate";
import sparqlFixture from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/eu-ecj-sparql.json";
import { euEcjAdapter } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  abortableSleep,
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { EU_COMPLETION_LIMITS } from "@/api/handlers/case-law/ingestion/eu-completion";
import { ecjCompletionFingerprint } from "@/api/handlers/case-law/ingestion/eu-completion-protection";
import { createEuCompletionStore } from "@/api/handlers/case-law/ingestion/eu-completion-store";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { writeOrderedDocumentHold } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { zstdCompressAsync } from "@/api/lib/compression";
import { executedRows } from "@/api/lib/db/executed-rows";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { corpusMemberDigest } from "@/api/lib/legal-search/corpus-pack";
import {
  planCorpusPacks,
  putCorpusPacks,
} from "@/api/lib/legal-search/corpus-pack-writer";
import { RECONCILIATION_PART_RETRY } from "@/api/lib/legal-search/reconciliation-store";
import { isUsableStaticCredential } from "@/api/lib/s3/credentials";
import { isRecord } from "@/api/lib/type-guards";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { EU_ECJ_BINDING } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import { runEuCompletionTickFixture } from "@/api/tests/helpers/eu-completion-tick";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import {
  elapsePublisherHold,
  readDatabaseNowMs,
} from "@/api/tests/helpers/publisher-hold";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { withdrawLinkedDecisions } from "@/api/tests/helpers/withdraw-linked-decisions";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

registerSharedPublisherGate();

const testState = createTestState({ file: import.meta.path, config: {} });

const testFetchState = createTestFetch();

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// Background maintenance can legitimately hold the real gate. Tests of other
// boundaries own their healthy verdict; the load fixture retains the real reader.
const healthyCompletionFixture = {
  healthConfig: { busyWindows: [] },
  readHealthVerdict: async () => ({ kind: "normal", signals: [] }),
} satisfies NonNullable<Parameters<typeof runEuCompletionTickFixture>[1]>;

if (!databaseUrl || !enabled) {
  describe.skip("EU completion real scheduled wiring", () => {
    test("requires explicit PostgreSQL fixture opt-in", () =>
      expect(true).toBe(true));
  });
} else {
  describe("EU completion real scheduled wiring", () => {
    const database = openGatedTestDatabase(databaseUrl);
    // A generation of the suite's own, so the completion writer is held to
    // the seeding rule.
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const { db } = database;
    const withSource = async (
      run: (sourceId: SafeId<"caseLawSource">) => Promise<void>,
    ) => {
      expect(envBase.DATABASE_URL).toBe(databaseUrl);
      expect(envDbLoadGate.DB_LOAD_GATE_EBS_SIGNAL).toBe("disabled");
      expect(
        envDbLoadGate.DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER,
      ).toBeUndefined();
      const existing = await db
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.EU_ECJ));
      if (existing.length !== 0) {
        panic(
          "Scheduled completion fixture requires an unoccupied EU source key",
        );
      }
      const sourceId = createSafeId<"caseLawSource">();
      const previousGlobal = (
        await db
          .select()
          .from(euCompletionControls)
          .where(eq(euCompletionControls.key, "global"))
      ).at(0);
      const previousEnvironment = {
        CASE_LAW_EU_COMPLETION_ENABLED:
          process.env["CASE_LAW_EU_COMPLETION_ENABLED"],
        CASE_LAW_EU_COMPLETION_KILL_SWITCH:
          process.env["CASE_LAW_EU_COMPLETION_KILL_SWITCH"],
        CASE_LAW_EU_COMPLETION_MODE: process.env["CASE_LAW_EU_COMPLETION_MODE"],
        CASE_LAW_EU_COMPLETION_MAX_ROWS:
          process.env["CASE_LAW_EU_COMPLETION_MAX_ROWS"],
      };
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: ADAPTER_KEYS.EU_ECJ,
        name: "EU completion scheduled fixture",
      });
      testState.setEnv("CASE_LAW_EU_COMPLETION_ENABLED", "true");
      testState.setEnv("CASE_LAW_EU_COMPLETION_KILL_SWITCH", "false");
      testState.setEnv("CASE_LAW_EU_COMPLETION_MODE", "apply");
      testState.setEnv("CASE_LAW_EU_COMPLETION_MAX_ROWS", "1");
      try {
        await run(sourceId);
      } finally {
        if (previousEnvironment.CASE_LAW_EU_COMPLETION_ENABLED === undefined) {
          testState.deleteEnv("CASE_LAW_EU_COMPLETION_ENABLED");
        } else {
          testState.setEnv(
            "CASE_LAW_EU_COMPLETION_ENABLED",
            previousEnvironment.CASE_LAW_EU_COMPLETION_ENABLED,
          );
        }
        if (
          previousEnvironment.CASE_LAW_EU_COMPLETION_KILL_SWITCH === undefined
        ) {
          testState.deleteEnv("CASE_LAW_EU_COMPLETION_KILL_SWITCH");
        } else {
          testState.setEnv(
            "CASE_LAW_EU_COMPLETION_KILL_SWITCH",
            previousEnvironment.CASE_LAW_EU_COMPLETION_KILL_SWITCH,
          );
        }
        if (previousEnvironment.CASE_LAW_EU_COMPLETION_MODE === undefined) {
          testState.deleteEnv("CASE_LAW_EU_COMPLETION_MODE");
        } else {
          testState.setEnv(
            "CASE_LAW_EU_COMPLETION_MODE",
            previousEnvironment.CASE_LAW_EU_COMPLETION_MODE,
          );
        }
        if (previousEnvironment.CASE_LAW_EU_COMPLETION_MAX_ROWS === undefined) {
          testState.deleteEnv("CASE_LAW_EU_COMPLETION_MAX_ROWS");
        } else {
          testState.setEnv(
            "CASE_LAW_EU_COMPLETION_MAX_ROWS",
            previousEnvironment.CASE_LAW_EU_COMPLETION_MAX_ROWS,
          );
        }
        await db
          .delete(euCompletionApprovals)
          .where(eq(euCompletionApprovals.sourceId, sourceId));
        await db
          .delete(euCompletionReceipts)
          .where(eq(euCompletionReceipts.sourceId, sourceId));
        await db.delete(databaseBackfillStates).where(
          inArray(
            databaseBackfillStates.name,
            ["apply", "dry-run"].map(
              (mode) =>
                `eu-completion:${sourceId}:${mode}:${PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ]}`,
            ),
          ),
        );
        await db
          .delete(euCompletionControls)
          .where(eq(euCompletionControls.sourceId, sourceId));
        await db
          .delete(euCompletionControls)
          .where(eq(euCompletionControls.key, "global"));
        if (previousGlobal !== undefined) {
          await db.insert(euCompletionControls).values(previousGlobal);
        }
        await db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
    };

    const startCompletionFixtureStorage = () => {
      expect(isUsableStaticCredential(envBase.S3_ACCESS_KEY_ID)).toBe(true);
      expect(isUsableStaticCredential(envBase.S3_SECRET_ACCESS_KEY)).toBe(true);
      const endpoint = envBase.S3_ENDPOINT;
      expect(
        envBase.S3_CREDENTIALS_PROVIDER === "env" ||
          (envBase.S3_CREDENTIALS_PROVIDER === "auto" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(
              new URL(endpoint).hostname,
            )),
      ).toBe(true);
      return startFakeS3();
    };

    const readCompletionCapture = async (part: "html" | "fmx.xml") =>
      new TextDecoder().decode(
        Bun.gunzipSync(
          await Bun.file(
            new URL(
              `../handlers/case-law/ingestion/parsers/__fixtures__/eu-ecj/${EU_ECJ_BINDING.celex.value}.en.${part}.gz`,
              import.meta.url,
            ),
          ).bytes(),
        ),
      );

    const createCompletionDecisionFixture = async (
      sourceId: SafeId<"caseLawSource">,
      options: {
        offloaded?: { textS3Key?: string; astS3Key?: string };
        pendingPart?: "notice" | "formex";
        coherentCapture?: true;
        useCanonicalWriter?: true;
      } = {},
    ) => {
      const store = createEuCompletionStore({
        db,
        now: () => Temporal.Now.instant().epochMilliseconds,
      });
      const pendingRead = {
        type: "unavailable",
        scope: "part",
        cause: {
          kind: "status",
          status: options.pendingPart === "notice" ? 500 : 503,
        },
        consecutiveCycles: 1,
      };
      const pendingParts: Record<string, string> = {};
      if (options.pendingPart !== undefined) {
        const part = options.pendingPart;
        if (part === "formex") {
          const notice = await successfulPublisher(
            "https://publications.europa.eu/resource/celex/62021CJ0128",
          );
          pendingParts["notice"] = await notice.text();
        }
        pendingParts[`${part}-state`] = `${part}:pending`;
        pendingParts[`${part}-pending-cause`] = JSON.stringify(pendingRead);
      }
      const payload = encodeSourceRawEnvelope({
        ...pendingParts,
        document: options.coherentCapture
          ? await readCompletionCapture("html")
          : await Bun.file(
              new URL(
                "../handlers/case-law/ingestion/adapters/__fixtures__/eu-ecj-fulltext-en.html",
                import.meta.url,
              ),
            ).text(),
      });
      const metadata = options.coherentCapture
        ? {
            celex: EU_ECJ_BINDING.celex.value,
            ecli: EU_ECJ_BINDING.ecli.value,
            decisionDate: EU_ECJ_BINDING.date.value,
          }
        : {
            celex: "62021CJ0128",
            ecli: "ECLI:EU:C:2024:49",
            decisionDate: "2024-01-18",
          };
      if (euEcjAdapter.reparseStoredRaw === undefined) {
        panic("EU adapter has no stored-raw parser");
      }
      const parsed = await euEcjAdapter.reparseStoredRaw({
        raw: new TextEncoder().encode(payload),
        contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        caseNumber: options.coherentCapture ? "C-128/22" : "C-128/21",
        sourceDocumentId: null,
        language: "en",
        court: "Court of Justice",
        ecli: metadata.ecli,
        decisionDate: metadata.decisionDate,
        decisionType: "judgment",
        sourceUrl: null,
        documentUrl: null,
        metadata,
      });
      if (parsed.type !== "parsed") {
        panic("Canonical EU fixture failed to parse");
      }
      const candidate = parsed.result;
      if (options.useCanonicalWriter) {
        const scopedDb = createIngestionDb(markRlsDatabase(db));
        const lease =
          (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
          panic("Fixture failed to acquire canonical writer lease");
        const signal = AbortSignal.timeout(20_000);
        try {
          const observationOrder = await allocateSourceObservationOrder({
            scopedDb,
            sourceId,
            leaseToken: lease.leaseToken,
          });
          const written = (
            await processDecision({
              input: candidate,
              scopedDb,
              sourceId,
              observedAt: new Date(createTestClock().now()),
              observationOrder,
              signal,
              s3Policy: { mode: "replay-strict", signal },
              refresh: DECISION_REFRESH.ALWAYS,
            })
          ).unwrap();
          expect(written.inserted).toBe(true);
        } finally {
          await lease.release();
        }
      } else {
        const id = createSafeId<"caseLawDecision">();
        await insertProjectedFixtureDecisions(db, [
          {
            id,
            sourceId,
            caseNumber: candidate.caseNumber,
            sourceDocumentId: candidate.sourceDocumentId,
            court: candidate.court,
            country: candidate.country,
            language: candidate.language,
            ecli: candidate.ecli,
            decisionDate: candidate.decisionDate,
            decisionType: candidate.decisionType,
            sourceUrl: candidate.sourceUrl,
            documentUrl: candidate.documentUrl,
            metadata,
            ...options.offloaded,
            ...(options.pendingPart !== undefined
              ? {
                  sourceRaw: payload,
                  sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
                  fulltext: candidate.fulltext,
                  metadata: {
                    ...metadata,
                    _stellaPartialObservation: { detail: "secondary-pending" },
                    readOutcome: pendingRead,
                  },
                }
              : {}),
            parserVersion: 1,
          },
        ]);
      }
      const row = (
        await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId))
      ).at(0);
      if (row === undefined) {
        panic("Missing completion fixture decision");
      }
      return { store, row, candidate, payload };
    };
    const fetchedApprovedFixture = async (
      sourceId: SafeId<"caseLawSource">,
      options: {
        offloaded?: { textS3Key?: string; astS3Key?: string };
        receiptStage?: "fetched" | "pending";
        pendingPart?: "notice" | "formex";
        coherentCapture?: true;
        useCanonicalWriter?: true;
      } = {},
    ) => {
      const { store, row, candidate, payload } =
        await createCompletionDecisionFixture(sourceId, options);
      const claimedFingerprint = ecjCompletionFingerprint({
        existing: row,
        judges: [],
      });
      const reservation = {
        sourceId,
        parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
        limit: 1,
      };
      const reserveFetched = async (mode: "dry-run" | "apply") => {
        const receipt = (await store.reserve({ ...reservation, mode })).at(0);
        if (receipt === undefined) {
          panic("Missing completion fixture receipt");
        }
        if (mode === "apply" && options.receiptStage === "pending") {
          return receipt;
        }
        expect(await store.pickup(receipt.id)).toBe("ready");
        const fetched = await store.markFetched({
          id: receipt.id,
          payload,
          payloadHash: legacySha256Hex(payload),
          claimedFingerprint,
          target: "full",
          provenance: { requestHashes: [], requestedSurfaces: [] },
        });
        if (fetched.isErr()) {
          panic("Completion fixture exceeds its row byte limit");
        }
        if (fetched.value === null) {
          panic("Missing fetched completion fixture");
        }
        // Recovery starts after the previous pickup lease has expired.
        await db
          .update(euCompletionReceipts)
          .set({ retryAt: new Date(0) })
          .where(eq(euCompletionReceipts.id, fetched.value.id));
        const recovered = await store.getReceipt(fetched.value.id);
        return recovered;
      };
      const dry = await reserveFetched("dry-run");
      await store.finish({ id: dry.id, status: "dry-run" });
      const approvedAt = new Date();
      const approval = await store.approveSupervisedDryRun({
        sourceId,
        parserVersion: reservation.parserVersion,
        supervisedReceiptId: dry.id,
        evidenceRef: "fixture://canonical-completion",
        reviewedCounts: { reviewed: 1, accepted: 1, requiresReview: 0 },
        supervisedBy: "fixture-supervisor",
        supervisedAt: approvedAt,
        approvedBy: "fixture-approver",
        approvedAt,
      });
      if (approval.isErr()) {
        throw approval.error;
      }
      for (const controlSource of [null, sourceId]) {
        await store.setControl({
          sourceId: controlSource,
          state: "on",
          changedBy: "fixture",
          changedAt: new Date(),
        });
      }
      const receipt = await reserveFetched("apply");
      return { store, receipt, row, candidate };
    };

    const healthyPublisherRows = async (sourceId: SafeId<"caseLawSource">) =>
      (
        await db
          .select({ healthyRows: euCompletionControls.healthyRows })
          .from(euCompletionControls)
          .where(eq(euCompletionControls.sourceId, sourceId))
          .limit(1)
      ).at(0)?.healthyRows;

    const fixtureGate = (
      options: { clock?: () => number; sleep?: typeof abortableSleep } = {},
    ) => {
      const readClock =
        options.clock ?? (() => Temporal.Now.instant().epochMilliseconds);
      const {
        redis,
        admissions: reservations,
        cooldownUntil,
      } = publisherGateRedisFixture(readClock);
      const dependencies = {
        redis: () => redis,
        sleep: options.sleep ?? abortableSleep,
      };
      return { dependencies, reservations, cooldownUntil };
    };
    const withPublisher = async (options: {
      respond: (url: string, init?: RequestInit) => Promise<Response>;
      clock?: () => number;
      storageOrigin?: string;
      run: (sent: { url: string; at: number }[]) => Promise<void>;
    }) => {
      const sent: { url: string; at: number }[] = [];
      const fixtureFetch = globalThis.fetch;
      testFetchState.set(
        asFetchMock(
          mock(async (input, init) => {
            const url = input instanceof Request ? input.url : String(input);
            const { hostname, origin } = new URL(url);
            if (origin === options.storageOrigin) {
              return await fixtureFetch(input, init);
            }
            if (
              !["publications.europa.eu", "eur-lex.europa.eu"].includes(
                hostname,
              )
            ) {
              panic("Completion publisher fixture refuses an unrelated host");
            }
            sent.push({
              url,
              at: options.clock?.() ?? Temporal.Now.instant().epochMilliseconds,
            });
            return await options.respond(url, init);
          }),
        ),
      );
      try {
        await options.run(sent);
      } finally {
        testFetchState.restore();
      }
    };
    const successfulPublisher = async (url: string, init?: RequestInit) => {
      if (url.includes("sparql")) {
        const binding = sparqlFixture.results.bindings.at(
          typeof init?.body === "string" && init.body.includes("62021CJ0367")
            ? 1
            : 0,
        );
        if (binding === undefined) {
          panic("Missing canonical SPARQL fixture binding");
        }
        return new Response(
          JSON.stringify({
            results: {
              bindings: [
                {
                  ...binding,
                  language: {
                    type: "uri",
                    value:
                      "http://publications.europa.eu/resource/authority/language/ENG",
                  },
                  manifestation: {
                    type: "uri",
                    value:
                      "http://publications.europa.eu/resource/cellar/5980acd6-b5e4-11ee-b164-01aa75ed71a1.0011.05",
                  },
                },
              ],
            },
          }),
          { headers: { "Content-Type": "application/sparql-results+json" } },
        );
      }
      if (url.includes("/resource/celex/")) {
        return new Response(
          new TextDecoder().decode(
            Bun.gunzipSync(
              await Bun.file(
                new URL(
                  "../handlers/case-law/ingestion/adapters/__fixtures__/eu-ecj-notice-en.xml.gz",
                  import.meta.url,
                ),
              ).bytes(),
            ),
          ),
          { headers: { "Content-Type": "application/xml" } },
        );
      }
      if (url.endsWith("/DOC_1")) {
        // The recorded Formex belongs to C-128/22; this synthetic publisher
        // response must match the notice/listing fixture for C-128/21.
        const formex = new TextDecoder()
          .decode(
            Bun.gunzipSync(
              await Bun.file(
                new URL(
                  "../handlers/case-law/ingestion/parsers/__fixtures__/eu-ecj/62022CJ0128.en.fmx.xml.gz",
                  import.meta.url,
                ),
              ).bytes(),
            ),
          )
          .replaceAll("62022CJ0128", "62021CJ0128")
          .replaceAll("128/22", "128/21")
          .replaceAll("EU:C:2023:951", "EU:C:2024:49")
          .replaceAll('ISO="20231205"', 'ISO="20240118"');
        expect(parseFormexBibliography(formex)).toMatchObject({
          caseNumber: ["C-128/21"],
          celex: ["62021CJ0128"],
          ecli: ["EU:C:2024:49"],
        });
        return new Response(formex, {
          headers: { "Content-Type": "application/xml" },
        });
      }
      if (url.includes("/resource/cellar/")) {
        return new Response(
          await Bun.file(
            new URL(
              "../handlers/case-law/ingestion/adapters/__fixtures__/eu-ecj-fulltext-en.html",
              import.meta.url,
            ),
          ).text(),
          { headers: { "Content-Type": "text/html" } },
        );
      }
      return new Response(null, { status: 404 });
    };

    test("actual dry-run fetches through its gate while preserving every decision byte", async () => {
      await withSource(async (sourceId) => {
        const { row, store } = await createCompletionDecisionFixture(sourceId);
        for (const controlSource of [null, sourceId]) {
          await store.setControl({
            sourceId: controlSource,
            state: "on",
            changedBy: "fixture",
            changedAt: new Date(),
          });
        }
        const receipt = (
          await store.reserve({
            sourceId,
            mode: "dry-run",
            parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
            limit: 1,
          })
        ).at(0);
        if (receipt === undefined) {
          panic("Missing NEW dry-run fixture receipt");
        }
        expect(receipt.status).toBe("pending");
        testState.setEnv("CASE_LAW_EU_COMPLETION_MODE", "dry-run");
        const gate = fixtureGate();
        await withPublisher({
          respond: successfulPublisher,
          run: async (sent) => {
            const report = await withPublisherGateFixture(
              gate.dependencies,
              async () =>
                await runEuCompletionTickFixture(AbortSignal.timeout(20_000), {
                  ...healthyCompletionFixture,
                }),
            );
            expect(report).toMatchObject({
              status: "completed",
              attempted: 1,
              applied: 0,
              reviewRequired: 0,
            });
            expect(report.requests).toBe(sent.length);
            expect(sent.length).toBeGreaterThan(1);
            expect(gate.reservations.length).toBe(sent.length);
            expect(
              (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, row.id))
              ).at(0),
            ).toEqual(row);
            expect(await store.getReceipt(receipt.id)).toMatchObject({
              id: receipt.id,
              status: "dry-run",
              attempts: 1,
            });
            expect(await healthyPublisherRows(sourceId)).toBe(1);
            expect(sent).toHaveLength(4);
            expect(
              sent.some((request) => request.url.includes("/resource/celex/")),
            ).toBe(true);
            expect(sent.at(-1)?.url.endsWith("/DOC_1")).toBe(true);
          },
        });
      });
    }, 30_000);

    test.each([
      { status: 429, retryAfter: "60" },
      { status: 403, retryAfter: "60" },
      { status: 429, retryAfter: "315360000" },
      { status: 403, retryAfter: "315360000" },
    ])(
      "actual completion treats HTTP $status with Retry-After $retryAfter as a one-request publisher refusal",
      async ({ status, retryAfter }) => {
        await withSource(async (sourceId) => {
          const { row, store, receipt } = await fetchedApprovedFixture(
            sourceId,
            { receiptStage: "pending" },
          );
          let clock = Temporal.Now.instant().epochMilliseconds;
          const refusedFrom = await readDatabaseNowMs({ db, sourceId });
          const now = () => clock;
          const gate = fixtureGate({
            clock: now,
            sleep: async (ms) => {
              clock += ms;
            },
          });
          await withPublisher({
            clock: now,
            respond: async () =>
              new Response(null, {
                status,
                headers: { "Retry-After": retryAfter },
              }),
            run: async (sent) => {
              const report = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    {
                      ...healthyCompletionFixture,
                      now,
                    },
                  ),
              );
              expect(report).toMatchObject({
                status: "publisher-refused",
                requests: 1,
                attempted: 1,
                applied: 0,
              });
              expect(await healthyPublisherRows(sourceId)).toBe(0);
              expect(sent).toHaveLength(1);
              expect((await store.getReceipt(receipt.id)).status).toBe(
                "publisher-refused",
              );
              expect(gate.cooldownUntil()).toBeGreaterThan(clock);
              expect(report.publisherCooldownUntil).toBe(gate.cooldownUntil());
              expect(
                (await store.loadSourceGateState(sourceId)).holdUntil,
              ).toBeNull();
              const refused = await store.getReceipt(receipt.id);
              expect(refused.refusalHoldUntil).toEqual(refused.retryAt);

              // The gate forgot its cooldown: the stored hold stops the turn.
              const storedHold = await store.loadPublisherHold(sourceId);
              expect(storedHold).toBeGreaterThanOrEqual(
                refusedFrom + Number(retryAfter) * 1000,
              );
              const restarted = fixtureGate({ clock: now });
              const next = await withPublisherGateFixture(
                restarted.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    { ...healthyCompletionFixture, now },
                  ),
              );
              expect(restarted.cooldownUntil()).toBe(0);
              expect(next).toMatchObject({
                status: "publisher-refused",
                publisherCooldownUntil: storedHold,
                requests: 0,
                attempted: 0,
              });
              expect(sent).toHaveLength(1);

              expect(
                (
                  await db
                    .select()
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, row.id))
                ).at(0),
              ).toEqual(row);
            },
          });
        });
      },
      30_000,
    );

    // timeout: Three real database sessions open and close independent maintenance connections.
    test("Formex cooldown admits the next scheduled run at the gate deadline", async () => {
      await withSource(async (sourceId) => {
        const { store, receipt } = await fetchedApprovedFixture(sourceId, {
          receiptStage: "pending",
        });
        let clock = Temporal.Now.instant().epochMilliseconds;
        let refusing = true;
        const now = () => clock;
        const delay = 72 * 3_600_000;
        const gate = fixtureGate({
          clock: now,
          sleep: async (ms) => {
            clock += ms;
          },
        });
        const tick = async () =>
          await runEuCompletionTickFixture(AbortSignal.timeout(20_000), {
            ...healthyCompletionFixture,
            now,
          });
        await withPublisher({
          clock: now,
          respond: async (url, init) =>
            refusing && url.endsWith("/DOC_1")
              ? new Response(null, { headers: { "Retry-After": "259200" } })
              : await successfulPublisher(url, init),
          run: async (sent) =>
            await withPublisherGateFixture(gate.dependencies, async () => {
              const first = await tick();
              const refusedAt = sent.at(-1)?.at;
              if (refusedAt === undefined) {
                panic("Expected a Formex request");
              }
              const deadline = refusedAt + delay;
              expect(sent.at(-1)?.url.endsWith("/DOC_1")).toBe(true);
              expect(first).toMatchObject({
                status: "publisher-refused",
                publisherCooldownUntil: deadline,
                requests: 4,
              });
              expect(gate.cooldownUntil()).toBe(deadline);
              expect(
                (await store.loadSourceGateState(sourceId)).holdUntil,
              ).toBeNull();
              expect(
                (await store.getReceipt(receipt.id)).retryAt?.getTime(),
              ).toBeLessThan(deadline);

              refusing = false;
              clock = deadline - 1;
              const before = await tick();
              expect(before).toMatchObject({
                status: "publisher-refused",
                publisherCooldownUntil: deadline,
                attempted: 0,
                requests: 0,
              });
              expect(sent).toHaveLength(4);

              // The gate reopens by its clock, the stored hold by the database's.
              clock = deadline;
              expect(await tick()).toMatchObject({
                status: "publisher-refused",
                requests: 0,
              });
              await elapsePublisherHold({ db, sourceId });
              const resumed = await tick();
              expect(resumed.attempted).toBe(1);
              expect(resumed.requests).toBeGreaterThan(0);
              expect(sent.at(4)?.at).toBe(deadline);
            }),
        });
      });
    }, 60_000);

    test.each([
      { surface: "notice", status: 403, evidence: "status" },
      { surface: "notice", status: 503, evidence: "status" },
      { surface: "formex", status: 403, evidence: "status" },
      { surface: "formex", status: 200, evidence: "challenge" },
      { surface: "formex", status: 200, evidence: "retry-after" },
    ] as const)(
      "HTTP $status $evidence at the final $surface response stops before the adjacent document",
      async ({ surface, status, evidence }) => {
        await withSource(async (sourceId) => {
          const { row, store, receipt } = await fetchedApprovedFixture(
            sourceId,
            { receiptStage: "pending" },
          );
          if (
            row.sourceUrl === null ||
            !row.sourceUrl.includes("62021CJ0128")
          ) {
            panic(
              "Adjacent document fixture needs the first document source URL",
            );
          }
          const secondSourceUrl = row.sourceUrl.replace(
            "62021CJ0128",
            "62021CJ0367",
          );
          const secondId = createSafeId<"caseLawDecision">();
          await insertProjectedFixtureDecisions(db, [
            {
              ...row,
              id: secondId,
              caseNumber: "C-367/21",
              sourceDocumentId: "62021CJ0367:en",
              sourceUrl: secondSourceUrl,
              ecli: "ECLI:EU:C:2024:61",
              metadata: {
                celex: "62021CJ0367",
                ecli: "ECLI:EU:C:2024:61",
                decisionDate: "2024-01-18",
              },
            },
          ]);
          testState.setEnv("CASE_LAW_EU_COMPLETION_MAX_ROWS", "2");
          const notice = new TextDecoder().decode(
            Bun.gunzipSync(
              await Bun.file(
                new URL(
                  "../handlers/case-law/ingestion/adapters/__fixtures__/eu-ecj-notice-en.xml.gz",
                  import.meta.url,
                ),
              ).bytes(),
            ),
          );
          const formex = parseEcjNotice(notice).manifestations.find(
            (manifestation) => manifestation.type === "fmx4",
          );
          if (formex === undefined) {
            panic("Canonical notice fixture has no Formex manifestation");
          }
          const formexUrl = `${formex.uri.replace("http://", "https://")}/DOC_1`;
          const stoppedUrl =
            surface === "formex"
              ? formexUrl
              : "https://publications.europa.eu/resource/celex/62021CJ0128";
          let clock = Temporal.Now.instant().epochMilliseconds;
          const now = () => clock;
          const gate = fixtureGate({
            clock: now,
            sleep: async (ms) => {
              clock += ms;
            },
          });
          await withPublisher({
            clock: now,
            respond: async (url, init) => {
              if (url === stoppedUrl) {
                const body =
                  evidence === "challenge"
                    ? '<html><script src="/_Incapsula_Resource"></script></html>'
                    : null;
                return new Response(body, {
                  status,
                  headers:
                    evidence === "challenge"
                      ? {}
                      : {
                          "Retry-After":
                            evidence === "retry-after" ? "7200" : "60",
                        },
                });
              }
              if (surface === "formex" && url.includes("/resource/celex/")) {
                return new Response(notice, {
                  headers: { "Content-Type": "application/xml" },
                });
              }
              return await successfulPublisher(url, init);
            },
            run: async (sent) => {
              const report = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    {
                      ...healthyCompletionFixture,
                      now,
                    },
                  ),
              );
              expect(report).toMatchObject({
                status: status === 503 ? "failed" : "publisher-refused",
                attempted: 1,
                applied: 0,
              });
              expect(sent).toHaveLength(surface === "notice" ? 3 : 4);
              expect(sent.at(-1)?.url).toBe(stoppedUrl);
              expect(report.requests).toBe(sent.length);
              expect(await healthyPublisherRows(sourceId)).toBe(0);
              const sourceHold = (await store.loadSourceGateState(sourceId))
                .holdUntil;
              if (status === 503) {
                expect(sourceHold).toBeGreaterThan(clock);
              } else {
                expect(sourceHold).toBeNull();
                expect((await store.getReceipt(receipt.id)).status).toBe(
                  "publisher-refused",
                );
                expect(gate.cooldownUntil()).toBeGreaterThan(clock);
                expect(report.publisherCooldownUntil).toBe(
                  gate.cooldownUntil(),
                );
              }
              expect(
                (
                  await db
                    .select()
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, row.id))
                ).at(0),
              ).toEqual(row);
              expect(
                (
                  await db
                    .select()
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, secondId))
                ).at(0)?.parserVersion,
              ).toBe(1);
              expect(
                (
                  await db
                    .select()
                    .from(euCompletionReceipts)
                    .where(eq(euCompletionReceipts.decisionId, secondId))
                ).every((adjacent) => adjacent.attempts === 0),
              ).toBe(true);
            },
          });
        });
      },
      30_000,
    );

    test("Redis reservation failure sends no publisher request through the actual tick", async () => {
      await withSource(async (sourceId) => {
        await fetchedApprovedFixture(sourceId, { receiptStage: "pending" });
        await withPublisher({
          respond: successfulPublisher,
          run: async (sent) => {
            const report = await withPublisherGateFixture(
              {
                redis: () => ({
                  send: () => {
                    throw new TypeError("Fixture Redis unavailable");
                  },
                }),
                sleep: abortableSleep,
              },
              async () =>
                await runEuCompletionTickFixture(AbortSignal.timeout(20_000), {
                  ...healthyCompletionFixture,
                }),
            );
            expect(report.status).toBe("failed");
            expect(sent).toHaveLength(0);
          },
        });
      });
    }, 30_000);

    test("a stale reservation touched by the crawl stops before publisher traffic", async () => {
      await withSource(async (sourceId) => {
        const { store, receipt, row } = await fetchedApprovedFixture(sourceId, {
          receiptStage: "pending",
        });
        await db
          .update(caseLawDecisions)
          .set({ sourceHash: "fixture-live-crawl" })
          .where(eq(caseLawDecisions.id, row.id));
        await withPublisher({
          respond: successfulPublisher,
          run: async (sent) => {
            const report = await runEuCompletionTickFixture(
              AbortSignal.timeout(20_000),
              healthyCompletionFixture,
            );
            expect(report.applied).toBe(0);
            expect(sent).toHaveLength(0);
            expect((await store.getReceipt(receipt.id)).status).toBe(
              "superseded-by-crawl",
            );
          },
        });
      });
    }, 30_000);

    // timeout: the scheduled tick exercises the real database and a range read from the fixture store.
    test("packed raw above the decoded byte limit settles as too large before fetching", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { store, receipt, row } = await fetchedApprovedFixture(
            sourceId,
            { receiptStage: "pending" },
          );
          const { maxBytes } = EU_COMPLETION_LIMITS;
          const raw = new TextEncoder().encode(
            encodeSourceRawEnvelope({ document: " ".repeat(maxBytes) }),
          );
          const frame = await zstdCompressAsync(raw);
          expect(raw.byteLength).toBeGreaterThan(maxBytes);
          expect(frame.byteLength).toBeLessThan(maxBytes);
          const { packs, locations } = (
            await planCorpusPacks({
              jurisdiction: row.country,
              documents: [
                [
                  {
                    documentId: row.id,
                    kind: "raw",
                    contentHash: corpusMemberDigest(raw),
                    bytes: frame,
                  },
                ],
              ],
            })
          ).unwrap();
          const location =
            locations.get(row.id)?.raw ?? panic("Missing packed raw member");
          (await putCorpusPacks({ packs })).unwrap();
          await db
            .update(caseLawDecisions)
            .set({
              sourceRawS3Key: formatCorpusLocation(location),
              sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
            })
            .where(eq(caseLawDecisions.id, row.id));
          await withPublisher({
            respond: successfulPublisher,
            storageOrigin: storage.endpoint,
            run: async (sent) => {
              const report = await runEuCompletionTickFixture(
                AbortSignal.timeout(20_000),
                healthyCompletionFixture,
              );
              expect(report).toMatchObject({
                status: "completed",
                attempted: 1,
                failed: 1,
                applied: 0,
                requests: 0,
              });
              expect(sent).toHaveLength(0);
              expect((await store.getReceipt(receipt.id)).status).toBe(
                "too-large",
              );
              expect(
                storage.requests.some(
                  ({ method, key }) =>
                    method === "GET" && key === location.packKey,
                ),
              ).toBe(true);
            },
          });
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    test("a live crawl source lease prevents completion fetch and is not stolen", async () => {
      await withSource(async (sourceId) => {
        await fetchedApprovedFixture(sourceId, { receiptStage: "pending" });
        const lease = await acquireCaseLawSourceIngestionLease({
          scopedDb: createIngestionDb(markRlsDatabase(db)),
          sourceId,
        });
        if (lease === null) {
          panic("Fixture failed to acquire source lease");
        }
        try {
          await withPublisher({
            respond: successfulPublisher,
            run: async (sent) => {
              const report = await runEuCompletionTickFixture(
                AbortSignal.timeout(20_000),
                healthyCompletionFixture,
              );
              expect(report.status).toBe("held");
              expect(sent).toHaveLength(0);
              expect(
                (
                  await db
                    .select()
                    .from(caseLawSources)
                    .where(eq(caseLawSources.id, sourceId))
                ).at(0)?.ingestionLeaseToken,
              ).toBe(lease.leaseToken);
            },
          });
        } finally {
          await lease.release();
        }
      });
    }, 30_000);

    test("missing durable approval blocks a pending fetch and every decision write", async () => {
      await withSource(async (sourceId) => {
        const { row } = await fetchedApprovedFixture(sourceId, {
          receiptStage: "pending",
        });
        await db
          .delete(euCompletionApprovals)
          .where(eq(euCompletionApprovals.sourceId, sourceId));
        await withPublisher({
          respond: successfulPublisher,
          run: async (sent) => {
            const report = await runEuCompletionTickFixture(
              AbortSignal.timeout(20_000),
              healthyCompletionFixture,
            );
            expect(report).toMatchObject({
              status: "approval-required",
              attempted: 0,
              requests: 0,
              applied: 0,
            });
            expect(sent).toHaveLength(0);
            expect(
              (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, row.id))
              ).at(0),
            ).toEqual(row);
          },
        });
      });
    }, 30_000);

    test("a saturated durable hourly budget prevents the first HTTP send", async () => {
      await withSource(async (sourceId) => {
        await fetchedApprovedFixture(sourceId, { receiptStage: "pending" });
        const hour = new Date(
          Math.floor(Temporal.Now.instant().epochMilliseconds / 3_600_000) *
            3_600_000,
        );
        const previous = (
          await db
            .select()
            .from(euCompletionRequestHours)
            .where(eq(euCompletionRequestHours.hour, hour))
        ).at(0);
        await db
          .insert(euCompletionRequestHours)
          .values({ hour, requests: 3600 })
          .onConflictDoUpdate({
            target: euCompletionRequestHours.hour,
            set: { requests: 3600 },
          });
        try {
          await withPublisher({
            respond: successfulPublisher,
            run: async (sent) => {
              const gate = fixtureGate();
              const report = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    healthyCompletionFixture,
                  ),
              );
              expect(report).toMatchObject({
                status: "request-budget",
                requests: 0,
                applied: 0,
              });
              expect(sent).toHaveLength(0);
              expect(gate.reservations).toHaveLength(0);
            },
          });
        } finally {
          await db
            .delete(euCompletionRequestHours)
            .where(eq(euCompletionRequestHours.hour, hour));
          if (previous !== undefined) {
            await db.insert(euCompletionRequestHours).values(previous);
          }
        }
      });
    }, 30_000);

    test("the real load verdict rejects work before publisher traffic or pickup", async () => {
      await withSource(async (sourceId) => {
        const { store, receipt } = await fetchedApprovedFixture(sourceId, {
          receiptStage: "pending",
        });
        await withPublisher({
          respond: successfulPublisher,
          run: async (sent) => {
            const report = await runEuCompletionTickFixture(
              AbortSignal.timeout(20_000),
              {
                healthConfig: {
                  busyWindows: [
                    { start: "00:00", end: "23:59", timeZone: "UTC" },
                    { start: "23:58", end: "00:01", timeZone: "UTC" },
                  ],
                },
              },
            );
            expect(report).toMatchObject({
              status: "held",
              attempted: 0,
              requests: 0,
            });
            expect(sent).toHaveLength(0);
            expect((await store.getReceipt(receipt.id)).attempts).toBe(0);
          },
        });
      });
    }, 30_000);

    test("an occupied heavy-work slot rejects the actual tick before requests", async () => {
      await withSource(async (sourceId) => {
        await fetchedApprovedFixture(sourceId, { receiptStage: "pending" });
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const session = await openClient().sql.reserve();
          const slot = createHeavyWorkSlot({
            kind: "operator_job",
            session: {
              query: async (statement, parameters) =>
                await session.unsafe<{ acquired: boolean }[]>(statement, [
                  ...parameters,
                ]),
            },
          });
          try {
            const acquired = await slot.tryAcquire();
            expect(acquired.isOk()).toBe(true);
            if (acquired.isOk()) {
              expect(acquired.value).toBe(true);
            }
            await withPublisher({
              respond: successfulPublisher,
              run: async (sent) => {
                const report = await runEuCompletionTickFixture(
                  AbortSignal.timeout(20_000),
                  healthyCompletionFixture,
                );
                expect(report.status).toBe("held");
                expect(sent).toHaveLength(0);
              },
            });
          } finally {
            await slot.close();
            await session.release();
          }
        });
      });
    }, 30_000);

    test("the job run slot shares send spacing with an ordinary crawl request", async () => {
      await withSource(async (sourceId) => {
        const { store } = await createCompletionDecisionFixture(sourceId);
        for (const controlSource of [null, sourceId]) {
          await store.setControl({
            sourceId: controlSource,
            state: "on",
            changedBy: "fixture",
            changedAt: new Date(),
          });
        }
        testState.setEnv("CASE_LAW_EU_COMPLETION_MODE", "dry-run");
        let clock = 1000;
        const readClock = () => clock;
        const gate = fixtureGate({
          clock: readClock,
          sleep: async (delay) => {
            clock += delay;
          },
        });
        await withPublisher({
          respond: successfulPublisher,
          clock: readClock,
          run: async (sent) => {
            await withPublisherGateFixture(gate.dependencies, async () => {
              await fetchPublisher(
                "https://publications.europa.eu/completion-crawl-fixture",
                {
                  adapterKey: ADAPTER_KEYS.EU_ECJ,
                  fetchStage: "listing",
                  timeoutMs: HAPPY_PATH_TIMEOUT_MS,
                },
              );
              const report = await runEuCompletionTickFixture(
                AbortSignal.timeout(20_000),
                healthyCompletionFixture,
              );
              expect(report.requests).toBe(sent.length - 1);
            });
            expect(sent.length).toBeGreaterThan(2);
            for (let index = 1; index < sent.length; index++) {
              const previous = sent.at(index - 1);
              const current = sent.at(index);
              if (previous === undefined || current === undefined) {
                panic("Missing paced fixture send");
              }
              const currentReservation = gate.reservations.at(index);
              const previousReservation = gate.reservations.at(index - 1);
              if (
                currentReservation === undefined ||
                previousReservation === undefined
              ) {
                panic("Missing shared gate reservation");
              }
              expect(
                currentReservation - previousReservation,
              ).toBeGreaterThanOrEqual(1000);
              expect(current.at).toBeGreaterThanOrEqual(currentReservation);
              expect(previous.at).toBeGreaterThanOrEqual(previousReservation);
            }
          },
        });
      });
    }, 30_000);

    // timeout: Runs the supervised scheduler and its receipt selection against PostgreSQL.
    test.each(["fresh", "queued"] as const)(
      "scheduled completion leaves a %s receipt to the exhausted reconciliation retry",
      async (stage) => {
        await withSource(async (sourceId) => {
          const storage = startCompletionFixtureStorage();
          try {
            const { row, receipt } = await fetchedApprovedFixture(sourceId, {
              pendingPart: "notice",
              receiptStage: "pending",
            });
            if (stage === "fresh") {
              await db
                .delete(euCompletionReceipts)
                .where(eq(euCompletionReceipts.id, receipt.id));
            }
            const identityKey =
              listingIdentityKey({
                type: "document",
                sourceDocumentId:
                  row.sourceDocumentId ?? panic("Expected publisher identity"),
              }) ?? panic("Expected a keyable publisher identity");
            await db.insert(caseLawReconciliationItems).values({
              id: createSafeId<"caseLawReconciliationItem">(),
              sourceId,
              slice: "2023",
              identityKey,
              payload: { celex: EU_ECJ_BINDING.celex.value, language: "en" },
              status: "terminal",
              attempts: 3,
              lastError: RECONCILIATION_PART_RETRY.EXHAUSTED,
            });
            const gate = fixtureGate();
            await withPublisher({
              respond: async () =>
                panic("Exhausted retry must own the publisher read"),
              run: async (sent) => {
                const report = await withPublisherGateFixture(
                  gate.dependencies,
                  async () =>
                    await runEuCompletionTickFixture(
                      AbortSignal.timeout(20_000),
                      healthyCompletionFixture,
                    ),
                );
                expect(report).toMatchObject({ attempted: 0, requests: 0 });
                expect(sent).toEqual([]);
                const applyReceipts = await db
                  .select()
                  .from(euCompletionReceipts)
                  .where(
                    and(
                      eq(euCompletionReceipts.sourceId, sourceId),
                      eq(euCompletionReceipts.mode, "apply"),
                    ),
                  );
                expect(applyReceipts).toEqual(
                  stage === "fresh" ? [] : [receipt],
                );
              },
            });
          } finally {
            storage.stop();
          }
        });
      },
      30_000,
    );

    // timeout: Applies a supervised completion cycle through PostgreSQL.
    test("a pending notice with a new read failure remains retryable", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { row, receipt, store } = await fetchedApprovedFixture(
            sourceId,
            {
              pendingPart: "notice",
              receiptStage: "pending",
            },
          );
          const gate = fixtureGate();
          await withPublisher({
            respond: async (url, init) =>
              url.includes("/resource/celex/")
                ? new Response("<NOTICE/>", {
                    headers: { "Content-Type": "application/xml" },
                  })
                : await successfulPublisher(url, init),
            run: async (sent) => {
              const report = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    healthyCompletionFixture,
                  ),
              );
              expect(report).toMatchObject({
                attempted: 1,
                applied: 0,
                reviewRequired: 0,
                failed: 0,
                retries: 1,
                requests: 3,
              });
              expect(sent.at(-1)?.url).toContain("/resource/celex/");
              const saved = await store.getReceipt(receipt.id);
              expect(saved).toMatchObject({
                status: "failed-backoff",
                completedAt: null,
                detail: "publisher-part",
                payload: null,
                writtenSourceHash: null,
              });
              expect(saved.retryAt).toBeInstanceOf(Date);
              expect(
                (await store.loadSourceGateState(sourceId)).holdUntil,
              ).toBeNull();
              const current = (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, row.id))
              ).at(0);
              expect(current).toEqual(row);
            },
          });
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    // timeout: Runs both an approved partial write and the later part completion through PostgreSQL and the corpus mirror.
    test("the scheduled full completion writes the notice while Formex is pending", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { row, receipt, store } = await fetchedApprovedFixture(
            sourceId,
            {
              pendingPart: "notice",
              receiptStage: "pending",
              coherentCapture: true,
            },
          );
          const gate = fixtureGate();
          let partAvailable = false;
          await withPublisher({
            respond: async (url, init) => {
              if (url.includes("sparql")) {
                return Response.json({
                  results: { bindings: [EU_ECJ_BINDING] },
                });
              }
              if (url.endsWith("/DOC_1")) {
                return partAvailable
                  ? new Response(await readCompletionCapture("fmx.xml"), {
                      headers: { "Content-Type": "application/xml" },
                    })
                  : new Response(null, { status: 503 });
              }
              if (url.includes("/resource/cellar/")) {
                return new Response(await readCompletionCapture("html"), {
                  headers: { "Content-Type": "application/xhtml+xml" },
                });
              }
              return await successfulPublisher(url, init);
            },
            run: async (sent) => {
              const tick = async () =>
                await withPublisherGateFixture(
                  gate.dependencies,
                  async () =>
                    await runEuCompletionTickFixture(
                      AbortSignal.timeout(20_000),
                      healthyCompletionFixture,
                    ),
                );
              const selectDecision = async () =>
                (
                  await db
                    .select()
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, row.id))
                ).at(0);
              const first = await tick();
              expect(first).toMatchObject({
                status: "completed",
                attempted: 1,
                applied: 1,
                requests: 4,
              });
              const pending = await selectDecision();
              expect(pending?.fulltext).toBe(row.fulltext);
              expect(pending?.metadata).toMatchObject({
                _stellaPartialObservation: { detail: "secondary-pending" },
                readOutcome: {
                  type: "unavailable",
                  scope: "part",
                  cause: { kind: "status", status: 503 },
                },
              });
              expect(pending?.metadata?.["noticeCelex"]).toBeDefined();
              expect(pending?.metadata?.["formexCelex"]).toBeUndefined();
              expect(await store.getReceipt(receipt.id)).toMatchObject({
                status: "applied",
                target: "full",
                completionSourceHash: null,
              });
              expect(
                (await store.loadSourceGateState(sourceId)).holdUntil,
              ).toBeNull();

              const firstRequests = sent.length;
              partAvailable = true;
              const second = await tick();
              const receipts = await db
                .select({
                  status: euCompletionReceipts.status,
                  detail: euCompletionReceipts.detail,
                })
                .from(euCompletionReceipts)
                .where(eq(euCompletionReceipts.decisionId, row.id));
              expect(second, JSON.stringify(receipts)).toMatchObject({
                status: "completed",
                attempted: 1,
                applied: 1,
                requests: 1,
              });
              expect(
                sent
                  .slice(firstRequests)
                  .map(({ url }) => new URL(url).pathname),
              ).toEqual([expect.stringMatching(/\/DOC_1$/u)]);
              const completed = await selectDecision();
              expect(completed?.fulltext).toBe(row.fulltext);
              expect(completed?.metadata?.["formexCelex"]).toBeDefined();
              expect(completed?.metadata?.["readOutcome"]).toBeUndefined();
              expect(
                completed?.metadata?.["_stellaPartialObservation"],
              ).toBeUndefined();
            },
          });
        } finally {
          storage.stop();
        }
      });
    }, 60_000);

    // timeout: Creates a supervised approval and applies the completion through PostgreSQL and the corpus mirror.
    test("the scheduled runner enrols and completes a stored pending Formex part", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { row, receipt } = await fetchedApprovedFixture(sourceId, {
            pendingPart: "formex",
            receiptStage: "pending",
          });
          // The supervised dry-run supplies approval. The scheduler itself
          // must discover the stored judgment and create its apply receipt.
          await db
            .delete(euCompletionReceipts)
            .where(eq(euCompletionReceipts.id, receipt.id));
          const scopedDb = createIngestionDb(markRlsDatabase(db));
          const setPartHold = async (
            state: Parameters<typeof writeOrderedDocumentHold>[0]["state"],
          ) => {
            const lease =
              (await acquireCaseLawSourceIngestionLease({
                scopedDb,
                sourceId,
              })) ??
              panic("Expected source lease for the completion hold fixture");
            try {
              expect(
                await writeOrderedDocumentHold({
                  scopedDb,
                  sourceId,
                  leaseToken: lease.leaseToken,
                  state,
                }),
              ).toBe(true);
            } finally {
              await lease.release();
            }
          };
          await setPartHold({
            origin: "reconciliation",
            documentId: "another-publisher-identity",
            canaryPart: "formex",
            marker: {
              type: "document-held",
              scope: "document",
              stopKind: "source_unreachable",
              consecutiveCycles: 1,
              reason: "Formex unavailable",
            },
          });
          const gate = fixtureGate();
          await withPublisher({
            respond: successfulPublisher,
            run: async (sent) => {
              const deferred = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    healthyCompletionFixture,
                  ),
              );
              expect(deferred).toMatchObject({
                status: "held",
                attempted: 1,
                applied: 0,
                requests: 0,
              });
              expect(sent).toEqual([]);
              expect(
                await db
                  .select({ status: euCompletionReceipts.status })
                  .from(euCompletionReceipts)
                  .where(
                    and(
                      eq(euCompletionReceipts.decisionId, row.id),
                      eq(euCompletionReceipts.mode, "apply"),
                    ),
                  ),
              ).toEqual([{ status: "pending" }]);
              await setPartHold(null);
              const report = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    healthyCompletionFixture,
                  ),
              );
              expect(report).toMatchObject({
                status: "completed",
                attempted: 1,
                applied: 1,
                requests: 1,
              });
              expect(sent.map(({ url }) => new URL(url).pathname)).toEqual([
                expect.stringMatching(/\/DOC_1$/u),
              ]);
              const completed = (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, row.id))
              ).at(0);
              expect(completed?.fulltext).toBe(row.fulltext);
              expect(completed?.metadata?.["formexCelex"]).toBeDefined();
              expect(completed?.metadata?.["readOutcome"]).toBeUndefined();
              expect(
                completed?.metadata?.["_stellaPartialObservation"],
              ).toBeUndefined();
              const applied = await db
                .select()
                .from(euCompletionReceipts)
                .where(
                  and(
                    eq(euCompletionReceipts.decisionId, row.id),
                    eq(euCompletionReceipts.mode, "apply"),
                  ),
                );
              expect(applied).toEqual([
                expect.objectContaining({
                  status: "applied",
                  target: "formex",
                }),
              ]);
              expect(applied[0]?.id).not.toBe(receipt.id);
            },
          });
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    // timeout: Writes a recorded judgment and completes its pending part through the real scheduled runner.
    test("ordinary Formex completion preserves the canonical stored bench and AST", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { row, receipt, store } = await fetchedApprovedFixture(
            sourceId,
            {
              pendingPart: "formex",
              receiptStage: "pending",
              coherentCapture: true,
              useCanonicalWriter: true,
            },
          );
          const readBench = async () =>
            await db
              .select({
                role: caseLawDecisionJudges.role,
                name: caseLawDecisionJudges.nameAsPrinted,
                position: caseLawDecisionJudges.position,
              })
              .from(caseLawDecisionJudges)
              .where(eq(caseLawDecisionJudges.decisionId, row.id))
              .orderBy(
                caseLawDecisionJudges.role,
                caseLawDecisionJudges.position,
              );
          const before = await readBench();
          expect(before.map(({ role }) => role)).toEqual([
            "advocate-general",
            "rapporteur",
          ]);
          expect(row.documentAst).not.toBeNull();
          const gate = fixtureGate();
          await withPublisher({
            respond: async (url) => {
              if (!url.endsWith("/DOC_1")) {
                panic("Ordinary Formex completion requested another part");
              }
              return new Response(await readCompletionCapture("fmx.xml"), {
                headers: { "Content-Type": "application/xml" },
              });
            },
            run: async (sent) => {
              const result = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    healthyCompletionFixture,
                  ),
              );
              const settled = await store.getReceipt(receipt.id);
              expect(
                settled,
                JSON.stringify({
                  status: settled.status,
                  detail: settled.detail,
                }),
              ).toMatchObject({ status: "applied", target: "formex" });
              expect(result).toMatchObject({
                status: "completed",
                attempted: 1,
                applied: 1,
                requests: 1,
              });
              expect(sent.map(({ url }) => new URL(url).pathname)).toEqual([
                expect.stringMatching(/\/DOC_1$/u),
              ]);
              const completed = (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, row.id))
              ).at(0);
              expect(completed?.documentAst).toStrictEqual(row.documentAst);
              expect(completed?.fulltext).toBe(row.fulltext);
              expect(await readBench()).toStrictEqual(before);
              expect(completed?.metadata?.["formexCelex"]).toBeDefined();
              expect(completed?.metadata?.["readOutcome"]).toBeUndefined();
            },
          });
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    for (const { form, damage } of DAMAGED_PAYLOADS) {
      test(`a stored payload ${form} sends its completion to review and asks the publisher nothing`, async () => {
        await withSource(async (sourceId) => {
          const storage = startCompletionFixtureStorage();
          try {
            const { row, receipt, store } = await fetchedApprovedFixture(
              sourceId,
              {
                pendingPart: "formex",
                receiptStage: "pending",
                coherentCapture: true,
                useCanonicalWriter: true,
              },
            );
            const key =
              row.sourceRawS3Key ?? panic("Expected a stored payload");
            const intact =
              storage.objects.get(`${envBase.S3_BUCKET}/${key}`) ??
              panic("Expected the stored payload's object");
            storage.put(envBase.S3_BUCKET, key, damage(intact.bytes));
            const gate = fixtureGate();
            await withPublisher({
              respond: async () =>
                await Promise.resolve(new Response(null, { status: 500 })),
              run: async (sent) => {
                const report = await withPublisherGateFixture(
                  gate.dependencies,
                  async () =>
                    await runEuCompletionTickFixture(
                      AbortSignal.timeout(20_000),
                      healthyCompletionFixture,
                    ),
                );
                expect(report).toMatchObject({
                  status: "completed",
                  attempted: 1,
                  applied: 0,
                  requests: 0,
                });
                expect(sent).toEqual([]);
                expect(await store.getReceipt(receipt.id)).toMatchObject({
                  status: "review-required",
                  detail: expect.stringContaining(key),
                });
                expect(
                  await db
                    .select()
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, row.id)),
                ).toEqual([row]);
                expect(
                  storage.requests.filter(
                    (request) =>
                      request.method === "GET" && request.key === key,
                  ),
                ).toHaveLength(1);
              },
            });
          } finally {
            storage.stop();
          }
        });
      });
    }

    test("actual scheduled wiring recovers an approved fetched envelope through the canonical writer", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { store, receipt, row, candidate } =
            await fetchedApprovedFixture(sourceId);
          const report = await runEuCompletionTickFixture(
            AbortSignal.timeout(20_000),
            healthyCompletionFixture,
          );
          expect(report).toMatchObject({
            status: "completed",
            attempted: 1,
            applied: 1,
            failed: 0,
            requests: 0,
          });
          const written = (
            await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, row.id))
          ).at(0);
          if (written === undefined) {
            panic("Canonical completion lost its decision");
          }
          if (candidate.fulltext === undefined) {
            panic("Canonical completion fixture requires fulltext");
          }
          expect(written.fulltext).toBe(candidate.fulltext);
          expect(written.parserVersion).toBe(
            PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
          );
          expect(written.corpusMirrorStatus).toBe("settled");
          expect(await store.getReceipt(receipt.id)).toMatchObject({
            status: "applied",
            writtenParserVersion: written.parserVersion,
            writtenSourceHash: written.sourceHash,
            writtenObservationOrder: written.sourceObservationOrder,
          });
          expect(
            storage.requests.some((request) => request.method === "PUT"),
          ).toBe(true);
          expect(
            (
              await db
                .select()
                .from(caseLawSources)
                .where(eq(caseLawSources.id, sourceId))
            ).at(0)?.ingestionLeaseToken,
          ).toBeNull();
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    for (const statement of ["text", "ast"] as const) {
      test(`actual scheduled wiring preserves an offloaded ${statement} statement on conflict`, async () => {
        await withSource(async (sourceId) => {
          const storage = startCompletionFixtureStorage();
          try {
            const key = `legal-corpus/fixture/${sourceId}/${statement}.zst`;
            const offloaded =
              statement === "text" ? { textS3Key: key } : { astS3Key: key };
            const { store, receipt, row, candidate } =
              await fetchedApprovedFixture(sourceId, { offloaded });
            const storedAst = candidate.documentAst;
            if (!("metadata" in storedAst)) {
              panic("Canonical fixture needs a complete document AST");
            }
            const payload =
              statement === "text"
                ? "Previously stored publisher statement"
                : JSON.stringify({
                    ...storedAst,
                    metadata: {
                      ...storedAst.metadata,
                      caseNumber: "C-preserved/21",
                    },
                  });
            storage.put(
              envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET,
              key,
              await zstdCompressAsync(payload),
              "application/zstd",
            );
            const objectsBefore = [...storage.objects.entries()];
            const report = await runEuCompletionTickFixture(
              AbortSignal.timeout(20_000),
              healthyCompletionFixture,
            );
            expect(report).toMatchObject({
              status: "completed",
              applied: 0,
              reviewRequired: 1,
              requests: 0,
            });
            expect(
              (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, row.id))
              ).at(0),
            ).toEqual(row);
            expect((await store.getReceipt(receipt.id)).status).toBe(
              "review-required",
            );
            expect(
              storage.requests.some(
                (request) => request.method === "GET" && request.key === key,
              ),
            ).toBe(true);
            expect(
              storage.requests.some((request) => request.method === "PUT"),
            ).toBe(false);
            expect([...storage.objects.entries()]).toEqual(objectsBefore);
          } finally {
            storage.stop();
          }
        });
      }, 30_000);
    }

    test("a live crawl can acquire the real source lease between two completion documents", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const {
            store,
            row,
            receipt: firstReceipt,
          } = await fetchedApprovedFixture(sourceId, {
            receiptStage: "pending",
          });
          if (
            row.sourceUrl === null ||
            !row.sourceUrl.includes("62021CJ0128")
          ) {
            panic(
              "Adjacent document fixture needs the first document source URL",
            );
          }
          const secondSourceUrl = row.sourceUrl.replace(
            "62021CJ0128",
            "62021CJ0367",
          );
          const secondId = createSafeId<"caseLawDecision">();
          await insertProjectedFixtureDecisions(db, [
            {
              ...row,
              id: secondId,
              caseNumber: "C-367/21",
              sourceDocumentId: "62021CJ0367:en",
              sourceUrl: secondSourceUrl,
              ecli: "ECLI:EU:C:2024:61",
              metadata: {
                celex: "62021CJ0367",
                ecli: "ECLI:EU:C:2024:61",
                decisionDate: "2024-01-18",
              },
            },
          ]);
          // Hold the first reservation while independently reserving its neighbour.
          await db
            .update(euCompletionReceipts)
            .set({ retryAt: new Date(Date.now() + 60_000) })
            .where(eq(euCompletionReceipts.id, firstReceipt.id));
          const secondReceipt = (
            await store.reserve({
              sourceId,
              mode: "apply",
              parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ],
              limit: 2,
            })
          ).find((receipt) => receipt.decisionId === secondId);
          if (secondReceipt === undefined) {
            panic("Missing adjacent completion fixture receipt");
          }
          await db
            .update(euCompletionReceipts)
            .set({ retryAt: null })
            .where(eq(euCompletionReceipts.id, firstReceipt.id));
          testState.setEnv("CASE_LAW_EU_COMPLETION_MAX_ROWS", "2");
          let clock = 1000;
          const gate = fixtureGate({
            clock: () => clock,
            sleep: async (delay) => {
              clock += delay;
            },
          });
          const crawlTokens: string[] = [];
          let completedDocuments = 0;
          await withPublisher({
            respond: successfulPublisher,
            clock: () => clock,
            run: async (sent) => {
              const report = await withPublisherGateFixture(
                gate.dependencies,
                async () =>
                  await runEuCompletionTickFixture(
                    AbortSignal.timeout(20_000),
                    {
                      ...healthyCompletionFixture,
                      afterDocument: async () => {
                        completedDocuments++;
                        if (completedDocuments !== 1) {
                          return;
                        }
                        const receipts = await Promise.all([
                          store.getReceipt(firstReceipt.id),
                          store.getReceipt(secondReceipt.id),
                        ]);
                        expect(
                          receipts.filter(
                            (receipt) => receipt.writtenAt !== null,
                          ),
                        ).toHaveLength(1);
                        const crawl = await acquireCaseLawSourceIngestionLease({
                          scopedDb: createIngestionDb(markRlsDatabase(db)),
                          sourceId,
                        });
                        if (crawl === null) {
                          panic(
                            "Completion retained the source lease between documents",
                          );
                        }
                        try {
                          crawlTokens.push(crawl.leaseToken);
                        } finally {
                          await crawl.release();
                        }
                      },
                    },
                  ),
              );
              expect(report).toMatchObject({
                status: "completed",
                attempted: 2,
                applied: 2,
                requests: 8,
              });
              expect(sent).toHaveLength(8);
            },
          });
          expect(crawlTokens).toHaveLength(1);
          expect(completedDocuments).toBe(2);
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    test("a fetched completion cannot pass the first withdrawal commit on a retired member", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        const canonical = createSafeId<"caseLawDecision">();
        try {
          const { row, receipt, store } =
            await fetchedApprovedFixture(sourceId);
          const { country, court, language, caseNumber } = row;
          await insertProjectedFixtureDecisions(db, [
            { id: canonical, sourceId, country, court, language, caseNumber },
          ]);
          await withdrawLinkedDecisions({
            scopedDb: createIngestionDb(markRlsDatabase(db)),
            canonical,
            members: [row.id],
            afterMark: async () => {
              await runEuCompletionTickFixture(
                AbortSignal.timeout(20_000),
                healthyCompletionFixture,
              );
              expect((await store.getReceipt(receipt.id)).status).toBe(
                "withdrawn",
              );
            },
          });
        } finally {
          storage.stop();
          await db
            .delete(caseLawDecisionAliases)
            .where(eq(caseLawDecisionAliases.canonicalDecisionId, canonical));
        }
      });
    });

    test("a withdrawal committed during the write-fence lock wait excludes an already empty decision", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { row, receipt, store } =
            await fetchedApprovedFixture(sourceId);
          expect(row.fulltext).toBeNull();
          expect(row.documentAst).toBeNull();
          expect(row.contentHash).toBeNull();
          expect(row.textS3Key).toBeNull();
          await withGatedTestClients(databaseUrl, async ({ openClient }) => {
            const blocker = openClient();
            const observer = openClient();
            const locked = Promise.withResolvers<undefined>();
            let injected = false;
            const running = runEuCompletionTickFixture(
              AbortSignal.timeout(20_000),
              {
                ...healthyCompletionFixture,
                beforeWriteFence: async () => {
                  if (injected) {
                    return;
                  }
                  injected = true;
                  await blocker.sql.unsafe("BEGIN");
                  // Preserve the fingerprint; the marker alone must fence this write.
                  await blocker.db
                    .update(caseLawDecisions)
                    .set({ fulltext: null, updatedAt: row.updatedAt })
                    .where(eq(caseLawDecisions.id, row.id));
                  await blocker.db.insert(caseLawIndexJobs).values({
                    id: createSafeId<"caseLawIndexJob">(),
                    decisionId: row.id,
                    operation: "withdraw",
                    status: "succeeded",
                    detail: "fixture concurrent withdrawal",
                  });
                  locked.resolve(undefined);
                },
              },
            );
            try {
              await Promise.race([
                locked.promise,
                running.then(() => panic("Fixture never reached write fence")),
              ]);
              const blockerPid = (
                await blocker.sql.unsafe<{ pid: number }[]>(
                  "SELECT pg_backend_pid() AS pid",
                )
              ).at(0)?.pid;
              if (blockerPid === undefined) {
                panic("Missing withdrawal backend pid");
              }
              await waitForExternalState({
                description: "a backend waits on the withdrawal",
                timeoutMs: 3000,
                read: async () =>
                  (
                    await observer.sql.unsafe<{ blocked: boolean }[]>(
                      "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))) AS blocked",
                      [blockerPid],
                    )
                  ).at(0)?.blocked === true,
              });
              await blocker.sql.unsafe("COMMIT");
              const report = await running;
              expect(report).toMatchObject({ attempted: 1, applied: 0 });
              expect((await store.getReceipt(receipt.id)).status).toBe(
                "withdrawn",
              );
              expect(
                (
                  await db
                    .select()
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, row.id))
                ).at(0),
              ).toEqual(row);
            } finally {
              await blocker.sql.unsafe("ROLLBACK");
              await running;
            }
          });
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    test.each([
      "approval",
      "global-control",
      "source-control",
      "fingerprint",
      "observation-order",
    ] as const)(
      "the owner write-transaction fence refuses a mid-tick %s mutation",
      async (mutation) => {
        await withSource(async (sourceId) => {
          const storage = startCompletionFixtureStorage();
          try {
            const { row, receipt, store } =
              await fetchedApprovedFixture(sourceId);
            const mutations: string[] = [];
            let expected = row;
            const report = await runEuCompletionTickFixture(
              AbortSignal.timeout(20_000),
              {
                ...healthyCompletionFixture,
                beforeWriteFence: async () => {
                  if (mutations.length > 0) {
                    return;
                  }
                  mutations.push(mutation);
                  switch (mutation) {
                    case "approval":
                      await db
                        .delete(euCompletionApprovals)
                        .where(eq(euCompletionApprovals.sourceId, sourceId));
                      break;
                    case "global-control":
                      await store.setControl({
                        sourceId: null,
                        state: "off",
                        changedBy: "fixture-mid-tick",
                        changedAt: new Date(),
                      });
                      break;
                    case "source-control":
                      await store.setControl({
                        sourceId,
                        state: "off",
                        changedBy: "fixture-mid-tick",
                        changedAt: new Date(),
                      });
                      break;
                    case "fingerprint":
                      await db
                        .update(caseLawDecisions)
                        .set({
                          metadata: {
                            ...row.metadata,
                            publisherStatement: "fixture-live-change",
                          },
                        })
                        .where(eq(caseLawDecisions.id, row.id));
                      break;
                    case "observation-order":
                      await db
                        .update(caseLawDecisions)
                        .set({ sourceObservationOrder: 0n })
                        .where(eq(caseLawDecisions.id, row.id));
                      break;
                  }
                  const changed = (
                    await db
                      .select()
                      .from(caseLawDecisions)
                      .where(eq(caseLawDecisions.id, row.id))
                  ).at(0);
                  if (changed === undefined) {
                    panic("Write-fence fixture lost its row");
                  }
                  expected = changed;
                },
              },
            );
            expect(mutations).toEqual([mutation]);
            expect(report.applied).toBe(0);
            expect(
              (
                await db
                  .select()
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, row.id))
              ).at(0),
            ).toEqual(expected);
            expect((await store.getReceipt(receipt.id)).writtenAt).toBeNull();
            if (
              mutation === "fingerprint" ||
              mutation === "observation-order"
            ) {
              expect((await store.getReceipt(receipt.id)).status).toBe(
                "superseded-by-crawl",
              );
            } else {
              expect(report.status).toBe("off");
            }
          } finally {
            storage.stop();
          }
        });
      },
      30_000,
    );

    test("restart finalizes a committed canonical write after switch-off without applying it again", async () => {
      await withSource(async (sourceId) => {
        const storage = startCompletionFixtureStorage();
        try {
          const { store, receipt, row, candidate } =
            await fetchedApprovedFixture(sourceId);
          const ingestionDb = createIngestionDb(markRlsDatabase(db));
          const lease = await acquireCaseLawSourceIngestionLease({
            scopedDb: ingestionDb,
            sourceId,
          });
          if (lease === null) {
            panic("Fixture failed to acquire canonical writer lease");
          }
          const signal = AbortSignal.timeout(20_000);
          try {
            const observationOrder = await allocateSourceObservationOrder({
              scopedDb: ingestionDb,
              sourceId,
              leaseToken: lease.leaseToken,
            });
            const writer = createReceiptedIngestionDb(markRlsDatabase(db), {
              before: async (tx) => {
                expect(await store.assertApprovalTx(tx, receipt)).toBe(true);
                expect(
                  await store.assertFetchedTx(tx, receipt.id),
                ).not.toBeNull();
              },
              after: async (tx) => {
                const written = (
                  await tx
                    .select({
                      hash: caseLawDecisions.sourceHash,
                      order: caseLawDecisions.sourceObservationOrder,
                    })
                    .from(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, row.id))
                ).at(0);
                if (
                  written === undefined ||
                  written.hash !== candidate.rawHash ||
                  written.order !== observationOrder
                ) {
                  return;
                }
                await store.markWrittenTx(tx, {
                  id: receipt.id,
                  decisionId: row.id,
                });
                testState.setEnv("CASE_LAW_EU_COMPLETION_KILL_SWITCH", "true");
              },
            });
            (
              await processDecision({
                input: candidate,
                sourceId,
                scopedDb: writer,
                signal,
                s3Policy: { mode: "replay-strict", signal },
                observedAt: new Date(),
                observationOrder,
                refresh: DECISION_REFRESH.ALWAYS,
              })
            ).unwrap();
          } finally {
            await lease.release();
          }
          const committed = (
            await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, row.id))
          ).at(0);
          const marked = await store.getReceipt(receipt.id);
          expect(marked.status).toBe("fetched");
          expect(marked.writtenAt).not.toBeNull();
          const versions = [...storage.versions.entries()];
          const puts = storage.requests.filter(
            (request) => request.method === "PUT",
          ).length;
          expect(
            (
              await runEuCompletionTickFixture(AbortSignal.timeout(20_000), {
                ...healthyCompletionFixture,
              })
            ).status,
          ).toBe("off");
          testState.setEnv("CASE_LAW_EU_COMPLETION_KILL_SWITCH", "false");
          await withPublisher({
            respond: successfulPublisher,
            run: async (sent) => {
              const report = await runEuCompletionTickFixture(
                AbortSignal.timeout(20_000),
                healthyCompletionFixture,
              );
              expect(report).toMatchObject({
                status: "completed",
                applied: 1,
                requests: 0,
              });
              expect(sent).toHaveLength(0);
            },
          });
          expect((await store.getReceipt(receipt.id)).status).toBe("applied");
          expect(
            (
              await db
                .select()
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.id, row.id))
            ).at(0),
          ).toEqual(committed);
          expect([...storage.versions.entries()]).toEqual(versions);
          expect(
            storage.requests.filter((request) => request.method === "PUT"),
          ).toHaveLength(puts);
        } finally {
          storage.stop();
        }
      });
    }, 30_000);

    test("receipt hooks use the owner around the ingestion role and roll back the row and marker together", async () => {
      await withSource(async (sourceId) => {
        const { store, receipt, row } = await fetchedApprovedFixture(sourceId);
        const roles: string[] = [];
        const captureRole = async (tx: Transaction) => {
          const result = executedRows(
            await tx.execute(sql`SELECT current_user AS role`),
          ).at(0);
          const role = isRecord(result) ? result["role"] : undefined;
          if (typeof role !== "string") {
            panic("Missing fixture transaction role");
          }
          roles.push(role);
        };
        const guardedDb = createReceiptedIngestionDb(markRlsDatabase(db), {
          before: async (tx) => {
            await captureRole(tx);
            expect(await store.assertApprovalTx(tx, receipt)).toBe(true);
            expect(await store.assertFetchedTx(tx, receipt.id)).not.toBeNull();
          },
          after: async (tx) => {
            await captureRole(tx);
            await store.markWrittenTx(tx, {
              id: receipt.id,
              decisionId: row.id,
            });
            panic("Fixture abort after canonical marker");
          },
        });
        const outcome = await Result.tryPromise(
          async () =>
            await guardedDb(async (tx) => {
              await captureRole(tx);
              await tx
                .update(caseLawDecisions)
                .set({
                  sourceHash: "fixture-canonical-hash",
                  parserVersion: receipt.parserVersion,
                  sourceObservationOrder: 1n,
                })
                .where(eq(caseLawDecisions.id, row.id));
            }),
        );
        expect(outcome.isErr()).toBe(true);
        expect(roles).toHaveLength(3);
        expect(roles.at(0)).not.toBe("stella_ingestion");
        expect(roles.at(1)).toBe("stella_ingestion");
        expect(roles.at(2)).toBe(roles.at(0));
        expect(
          (
            await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, row.id))
          ).at(0),
        ).toEqual(row);
        expect(await store.getReceipt(receipt.id)).toEqual(receipt);
      });
    });

    test("enabled environment cannot bypass durable off controls or acquire a source writer", async () => {
      await withSource(async (sourceId) => {
        const store = createEuCompletionStore({
          db,
          now: () => Temporal.Now.instant().epochMilliseconds,
        });
        await store.setControl({
          sourceId: null,
          state: "off",
          changedBy: "fixture",
          changedAt: new Date(),
        });
        await store.setControl({
          sourceId,
          state: "off",
          changedBy: "fixture",
          changedAt: new Date(),
        });
        const result = await runEuCompletionTickFixture(
          AbortSignal.timeout(10_000),
          healthyCompletionFixture,
        );
        expect(result).toMatchObject({
          status: "off",
          attempted: 0,
          requests: 0,
        });
        expect(
          (
            await db
              .select()
              .from(caseLawSources)
              .where(eq(caseLawSources.id, sourceId))
          ).at(0)?.ingestionLeaseToken,
        ).toBeNull();
        expect(
          await db
            .select()
            .from(euCompletionReceipts)
            .where(eq(euCompletionReceipts.sourceId, sourceId)),
        ).toHaveLength(0);
      });
    });

    test("the real gate admits the session but apply refuses absent durable supervised approval", async () => {
      await withSource(async (sourceId) => {
        const store = createEuCompletionStore({
          db,
          now: () => Temporal.Now.instant().epochMilliseconds,
        });
        await store.setControl({
          sourceId: null,
          state: "on",
          changedBy: "fixture",
          changedAt: new Date(),
        });
        await store.setControl({
          sourceId,
          state: "on",
          changedBy: "fixture",
          changedAt: new Date(),
        });
        const id = createSafeId<"caseLawDecision">();
        await insertProjectedFixtureDecisions(db, [
          {
            id,
            sourceId,
            caseNumber: "C-1/26",
            court: "Court of Justice",
            country: "EU",
            language: "en",
            parserVersion: 1,
          },
        ]);
        const before = (
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, id))
        ).at(0);
        const result = await runEuCompletionTickFixture(
          AbortSignal.timeout(10_000),
          healthyCompletionFixture,
        );
        expect(result).toMatchObject({
          status: "approval-required",
          attempted: 0,
          requests: 0,
        });
        expect(
          (
            await db
              .select()
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, id))
          ).at(0),
        ).toEqual(before);
        expect(
          await db
            .select()
            .from(euCompletionReceipts)
            .where(
              and(
                eq(euCompletionReceipts.sourceId, sourceId),
                eq(euCompletionReceipts.mode, "apply"),
              ),
            ),
        ).toHaveLength(0);
        expect(
          (
            await db
              .select()
              .from(caseLawSources)
              .where(eq(caseLawSources.id, sourceId))
          ).at(0)?.ingestionLeaseToken,
        ).toBeNull();
        expect(await store.loadControls(sourceId)).toEqual({
          global: "on",
          source: "on",
        });
      });
    });
  });
}
