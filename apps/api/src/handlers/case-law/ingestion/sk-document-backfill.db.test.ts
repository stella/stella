/**
 * The backfill's risk is its queue query, not its parsing: it decides
 * which rows are still waiting and in what order, and a wrong predicate
 * either loops on the same decisions forever, silently skips the
 * backlog, or leaves the decisions readers are waiting on at the back.
 * That is SQL, so it is tested against Postgres.
 *
 * Runs in the nightly Postgres job; skipped elsewhere.
 */
import { panic, Result } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import { PUBLISHER_REFUSAL_BASE_HOLD_MS } from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { DEFERRED_DOCUMENT_PROCESSORS } from "@/api/handlers/case-law/ingestion/adapters/deferred-document-processors";
import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import type { SafeId } from "@/api/lib/branded-types";
import { citationTextRevisionFingerprintSql } from "@/api/lib/case-law/citation-text-revision";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { EMPTY_CORPUS_CONTENT_HASHES } from "@/api/lib/legal-search/corpus-storage";
import { recordDocumentFetchRequest } from "@/api/lib/legal-search/deferred-document-state";
import {
  claimDocumentFetch,
  DOCUMENT_FETCH_FAILURE,
  fetchDecisionDocument,
  hasPendingDeferredDocumentsForSource,
  loadPendingDocuments,
  loadRemainingDocuments,
  loadRequestedDocuments,
  markDocumentUnavailable,
  MAX_DOCUMENT_FETCH_ATTEMPTS,
  MAX_DOCUMENT_PDF_BYTES,
  MAX_PRIORITY_FETCH_ATTEMPTS,
  storeBackfilledDocument,
} from "@/api/lib/legal-search/sk-document-backfill";
import type {
  DecisionDocumentOutcome,
  PendingDocument,
  SkDocumentRetentionCheck,
} from "@/api/lib/legal-search/sk-document-backfill";
import { SkDocumentNonPdfError } from "@/api/lib/legal-search/sk-document-fetch-diagnostics";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import {
  elapsePublisherHold,
  readDatabaseNowMs,
  readStoredPublisherHold,
} from "@/api/tests/helpers/publisher-hold";
import { readOfResponse } from "@/api/tests/helpers/publisher-read";
import { memorySkDocumentRawStorage } from "@/api/tests/helpers/sk-document-raw-storage";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { withdrawLinkedDecisions } from "@/api/tests/helpers/withdraw-linked-decisions";

registerSharedPublisherGate();

/**
 * Wide enough to hold the whole queue on the migrated-but-unseeded
 * database this suite runs against, so an ordering assertion sees every
 * row it created.
 */
const QUEUE_READ_LIMIT = 500;

/**
 * Keep only the decisions a test created, in the order the queue
 * returned them, so rows left by neighbouring tests cannot change the
 * assertion.
 */
const onlyThese = (
  queue: readonly PendingDocument[],
  ids: readonly SafeId<"caseLawDecision">[],
): SafeId<"caseLawDecision">[] => {
  const wanted = new Set<string>(ids);

  return queue.map((row) => row.id).filter((id) => wanted.has(id));
};

/**
 * What the promise rejected with; a resolution comes back wrapped so it can
 * never pass for the expected error. bun-types declares `.rejects.toX` as
 * void, so awaiting it trips type-aware lint; capture the rejection instead.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  await promise
    .then((value: unknown) => ({ resolved: value }))
    .catch((error: unknown) => error);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const parsedAst: DocumentAst = {
  version: 1,
  source: {
    system: "obcan.justice.sk",
    documentId: "backfill",
    webUrl: "https://example.test/web",
    printUrl: "",
  },
  metadata: {
    caseNumber: "1T/1/2026",
    ecli: null,
    court: "Okresný súd Bratislava I",
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "b1",
      anchorId: "h-1",
      type: "heading",
      level: 1,
      plainText: "Rozsudok",
      inlines: [{ type: "text", text: "Rozsudok" }],
    },
  ],
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("sk-courts document backfill", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("sk-courts document backfill", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const scopedDb: ScopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(tx));

    let sourceId: SafeId<"caseLawSource">;
    const created: SafeId<"caseLawDecision">[] = [];
    const probeSources: SafeId<"caseLawSource">[] = [];
    const suffix = Bun.randomUUIDv7().slice(0, 8);

    const insertDecision = async (values: {
      caseNumber: string;
      fulltext: string | null;
      documentUrl: string | null;
      decisionDate?: string;
      documentFetchRequestedAt?: Date;
      documentFetchAttemptedAt?: Date;
      documentFetchAttempts?: number;
      sourceHash?: string;
      contentHash?: string;
      corpusMirrorStatus?:
        | typeof CASE_LAW_CORPUS_MIRROR_STATUS.PENDING
        | typeof CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED;
      sourceObservationHash?: string;
      sourceObservationOrder?: bigint;
      sourceId?: SafeId<"caseLawSource">;
    }) => {
      const [row] = await db
        .insert(caseLawDecisions)
        .values({
          sourceId: values.sourceId ?? sourceId,
          caseNumber: values.caseNumber,
          court: "Okresný súd Bratislava I",
          country: "SVK",
          language: "sk",
          fulltext: values.fulltext,
          documentUrl: values.documentUrl,
          decisionDate: values.decisionDate,
          documentFetchRequestedAt: values.documentFetchRequestedAt,
          documentFetchAttemptedAt: values.documentFetchAttemptedAt,
          documentFetchAttempts: values.documentFetchAttempts,
          sourceHash: values.sourceHash,
          contentHash: values.contentHash,
          corpusMirrorStatus: values.corpusMirrorStatus,
          sourceObservationHash: values.sourceObservationHash,
          sourceObservationOrder: values.sourceObservationOrder,
        })
        .returning({ id: caseLawDecisions.id });
      if (!row) {
        throw new Error("expected decision row");
      }
      created.push(row.id);
      return row.id;
    };

    const claimFor = async (id: SafeId<"caseLawDecision">) => {
      const claim = await claimDocumentFetch(id, scopedDb);
      expect(claim.status).toBe("claimed");
      if (claim.status !== "claimed") {
        throw new Error("expected claimed snapshot");
      }
      return claim.decision;
    };

    const readFetchState = async (id: SafeId<"caseLawDecision">) =>
      await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: {
          documentFetchRequestedAt: true,
          documentFetchAttemptedAt: true,
          documentFetchAttempts: true,
        },
      });

    const textRevisionFingerprintFor = async (
      id: SafeId<"caseLawDecision">,
    ) => {
      const [row] = await db
        .select({
          fingerprint: citationTextRevisionFingerprintSql({
            contentHash: caseLawDecisions.contentHash,
            sections: caseLawDecisions.sections,
          }),
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id))
        .limit(1);
      if (!row) {
        throw new Error("expected text revision fingerprint");
      }
      return row.fingerprint;
    };

    beforeAll(async () => {
      // The queue resolves its source by adapter key, so the source must
      // carry the real one. Reuse an existing row rather than inserting
      // a duplicate: `adapter_key` is unique.
      const existing = await db.query.caseLawSources.findFirst({
        where: { adapterKey: { eq: ADAPTER_KEYS.SK_COURTS } },
        columns: { id: true },
      });
      if (existing) {
        sourceId = existing.id;
        return;
      }
      const [source] = await db
        .insert(caseLawSources)
        .values({
          adapterKey: ADAPTER_KEYS.SK_COURTS,
          name: "SK courts backfill test",
          enabled: false,
        })
        .returning({ id: caseLawSources.id });
      if (!source) {
        throw new Error("expected source row");
      }
      sourceId = source.id;
    });

    cleanUp(async () => {
      if (created.length > 0) {
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, created));
      }
      if (probeSources.length > 0) {
        await db
          .delete(caseLawSources)
          .where(inArray(caseLawSources.id, probeSources));
      }
    });

    test("backlog presence includes cooled-down and parked decisions", async () => {
      const [probeSource] = await db
        .insert(caseLawSources)
        .values({
          adapterKey: `sk-document-probe-${suffix}`,
          name: "SK document backlog probe",
          enabled: false,
        })
        .returning({ id: caseLawSources.id });
      if (!probeSource) {
        throw new Error("expected probe source row");
      }
      probeSources.push(probeSource.id);

      await insertDecision({
        sourceId: probeSource.id,
        caseNumber: `filled-probe-${suffix}`,
        fulltext: "already parsed",
        documentUrl: "https://example.test/filled-probe.pdf",
      });
      await insertDecision({
        sourceId: probeSource.id,
        caseNumber: `url-less-probe-${suffix}`,
        fulltext: null,
        documentUrl: null,
      });
      expect(
        await hasPendingDeferredDocumentsForSource({
          scopedDb,
          sourceId: probeSource.id,
        }),
      ).toBe(false);

      await insertDecision({
        sourceId: probeSource.id,
        caseNumber: `cooled-backlog-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/cooled-backlog.pdf",
        documentFetchAttemptedAt: new Date(),
        documentFetchAttempts: 1,
      });
      await insertDecision({
        sourceId: probeSource.id,
        caseNumber: `parked-backlog-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/parked-backlog.pdf",
        documentFetchAttempts: MAX_DOCUMENT_FETCH_ATTEMPTS,
      });

      expect(
        await loadRequestedDocuments({
          scopedDb,
          sourceId: probeSource.id,
          limit: 1,
        }),
      ).toEqual([]);
      expect(
        await loadRemainingDocuments({
          scopedDb,
          sourceId: probeSource.id,
          limit: 1,
        }),
      ).toEqual([]);
      expect(
        await hasPendingDeferredDocumentsForSource({
          scopedDb,
          sourceId: probeSource.id,
        }),
      ).toBe(true);
    });

    test("queues only decisions that are still waiting on a document", async () => {
      const waiting = await insertDecision({
        caseNumber: `waiting-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/waiting.pdf",
      });
      const parsed = await insertDecision({
        caseNumber: `done-${suffix}`,
        fulltext: "already parsed",
        documentUrl: "https://example.test/done.pdf",
      });
      // Marked unavailable by an earlier run: empty, not null.
      const unavailable = await insertDecision({
        caseNumber: `unavailable-${suffix}`,
        fulltext: "",
        documentUrl: "https://example.test/gone.pdf",
      });
      // Nothing to fetch, so it can never leave the queue.
      const noUrl = await insertDecision({
        caseNumber: `no-url-${suffix}`,
        fulltext: null,
        documentUrl: null,
      });

      const pending = await loadPendingDocuments({
        scopedDb,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        limit: QUEUE_READ_LIMIT,
      });
      const fixtures = [waiting, parsed, unavailable, noUrl];
      expect(onlyThese(pending, fixtures)).toEqual([waiting]);
    });

    test("withdrawal closes pending, claim and outstanding PDF stores on retired decisions", async () => {
      const row = {
        caseNumber: `withdraw-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/withdraw.pdf",
      };
      const canonical = await insertDecision({ ...row, fulltext: "Rozsudok" });
      const pending = await insertDecision(row);
      const claimed = await insertDecision(row);
      const decision = await claimFor(claimed);
      const members = [pending, claimed];
      const options = { scopedDb, sourceId, limit: QUEUE_READ_LIMIT };
      const queue = async () =>
        onlyThese(await loadRemainingDocuments(options), members);
      expect(await queue()).toContain(pending);
      await withdrawLinkedDecisions({ scopedDb, canonical, members });
      const document = {
        fulltext: "Rozsudok",
        documentAst: parsedAst,
        sections: [],
      };
      const stored = await storeBackfilledDocument({
        decision,
        scopedDb,
        document,
      });
      const after = await queue();
      const claim = await claimDocumentFetch(pending, scopedDb);
      expect(stored.unwrap()).toBe("superseded");
      expect(after).toEqual([]);
      expect(claim.status).toBe("held");
      const rowAfter = await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: claimed } },
        columns: { fulltext: true, textWithdrawnAt: true },
      });
      expect(rowAfter).toEqual({
        fulltext: null,
        textWithdrawnAt: null,
      });
      await db
        .update(caseLawDecisions)
        .set({ textWithdrawnAt: null })
        .where(eq(caseLawDecisions.id, canonical));
      await db
        .delete(caseLawDecisionAliases)
        .where(eq(caseLawDecisionAliases.canonicalDecisionId, canonical));
      expect(await queue()).toContain(pending);
      const resumed = await claimFor(pending);
      const filled = await storeBackfilledDocument({
        decision: resumed,
        scopedDb,
        document,
      });
      expect(filled.unwrap()).toBe("stored");
      const restored = await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: pending } },
        columns: { fulltext: true, retiredAt: true },
      });
      expect(restored).toEqual({
        fulltext: document.fulltext,
        retiredAt: null,
      });
    });

    test("a stored document leaves the queue with text, AST and sections", async () => {
      const id = await insertDecision({
        caseNumber: `store-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/store.pdf",
      });

      (
        await storeBackfilledDocument({
          decision: await claimFor(id),
          document: {
            fulltext: "Rozsudok\n\nOdôvodnenie:\n\nText.",
            documentAst: parsedAst,
            sections: [
              { index: 0, type: "header", title: null, text: "Rozsudok" },
            ],
          },
          scopedDb,
        })
      ).unwrap();

      const row = await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: {
          fulltext: true,
          documentAst: true,
          sections: true,
          parserVersion: true,
        },
      });

      expect(row?.fulltext).toContain("Odôvodnenie");
      expect(row?.sections).toHaveLength(1);
      expect(row?.parserVersion).toBe(PARSER_VERSIONS[ADAPTER_KEYS.SK_COURTS]);
      expect(
        row?.documentAst && "blocks" in row.documentAst
          ? row.documentAst.blocks.length
          : 0,
      ).toBe(1);

      const stillPending = await loadPendingDocuments({
        scopedDb,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        limit: 100,
      });
      expect(stillPending.map((pending) => pending.id)).not.toContain(id);
    });

    test("an unparseable document leaves the queue rather than repeating", async () => {
      const id = await insertDecision({
        caseNumber: `bad-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/bad.pdf",
      });

      await markDocumentUnavailable({
        decision: await claimFor(id),
        scopedDb,
      });

      const pending = await loadPendingDocuments({
        scopedDb,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        limit: 100,
      });
      expect(pending.map((row) => row.id)).not.toContain(id);

      const [row] = await db
        .select({ fulltext: caseLawDecisions.fulltext })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.id, id),
            eq(caseLawDecisions.sourceId, sourceId),
          ),
        );
      expect(row?.fulltext).toBe("");
    });

    test("marking unavailable invalidates pending corpus ownership", async () => {
      const id = await insertDecision({
        caseNumber: `unavailable-pending-${suffix}`,
        corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
        fulltext: null,
        documentUrl: "https://example.test/unavailable-pending.pdf",
        sourceObservationHash: "pending-hash",
        sourceObservationOrder: 7n,
      });

      await markDocumentUnavailable({
        decision: await claimFor(id),
        scopedDb,
      });

      const row = await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: { corpusMirrorStatus: true, fulltext: true },
      });
      expect(row).toEqual({
        corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        fulltext: "",
      });
    });

    test("a store can replace blank text but a second store protects the document", async () => {
      const id = await insertDecision({
        caseNumber: `converge-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/converge.pdf",
      });
      const stored = {
        fulltext: "Rozsudok\n\nOdôvodnenie:\n\nText.",
        documentAst: parsedAst,
        sections: [],
      };

      const decision = await claimFor(id);
      await db
        .update(caseLawDecisions)
        .set({ fulltext: " \t\n\u00a0" })
        .where(eq(caseLawDecisions.id, id));
      (
        await storeBackfilledDocument({
          decision,
          document: stored,
          scopedDb,
        })
      ).unwrap();
      // A second fetch of the same decision — the queue and a reader can
      // both reach it — must converge rather than replace what is there.
      (
        await storeBackfilledDocument({
          decision,
          document: { ...stored, fulltext: "Stale re-parse." },
          scopedDb,
        })
      ).unwrap();

      const row = await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: { fulltext: true },
      });

      expect(row?.fulltext).toBe(stored.fulltext);
    });

    test("a fetch that came back empty cannot erase a stored document", async () => {
      const id = await insertDecision({
        caseNumber: `no-erase-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/no-erase.pdf",
      });

      const decision = await claimFor(id);
      (
        await storeBackfilledDocument({
          decision,
          document: {
            fulltext: "Rozsudok\n\nOdôvodnenie:\n\nText.",
            documentAst: parsedAst,
            sections: [],
          },
          scopedDb,
        })
      ).unwrap();
      await markDocumentUnavailable({
        decision,
        scopedDb,
      });

      const row = await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: { fulltext: true },
      });

      expect(row?.fulltext).toContain("Odôvodnenie");
    });

    test("only the first reader's request is kept", async () => {
      const id = await insertDecision({
        caseNumber: `request-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/request.pdf",
      });
      const textRevisionFingerprint = await textRevisionFingerprintFor(id);

      await recordDocumentFetchRequest({
        decisionId: id,
        textRevisionFingerprint,
        documentUrl: "https://example.test/request.pdf",
        scopedDb,
      });
      const firstRequest = await readFetchState(id);
      await recordDocumentFetchRequest({
        decisionId: id,
        textRevisionFingerprint,
        documentUrl: "https://example.test/request.pdf",
        scopedDb,
      });
      const afterRepeat = await readFetchState(id);

      // A second reader must not push the decision back down its tier.
      expect(afterRepeat?.documentFetchRequestedAt).toEqual(
        firstRequest?.documentFetchRequestedAt ?? null,
      );
    });

    for (const changed of ["text revision", "document URL"] as const) {
      test(`demand for an earlier ${changed} does not prioritize the current one`, async () => {
        const oldDocumentUrl = `https://example.test/earlier-${suffix}.pdf`;
        const currentDocumentUrl = `https://example.test/current-${suffix}.pdf`;
        const expectedCurrentDocumentUrl =
          changed === "text revision" ? oldDocumentUrl : currentDocumentUrl;
        const id = await insertDecision({
          caseNumber: `earlier-request-${changed}-${suffix}`,
          fulltext: null,
          documentUrl: oldDocumentUrl,
          contentHash: "old-content-revision",
        });
        const oldTextRevisionFingerprint = await textRevisionFingerprintFor(id);

        await db
          .update(caseLawDecisions)
          .set(
            changed === "text revision"
              ? { contentHash: "current-content-revision" }
              : { documentUrl: currentDocumentUrl },
          )
          .where(eq(caseLawDecisions.id, id));
        await recordDocumentFetchRequest({
          decisionId: id,
          textRevisionFingerprint: oldTextRevisionFingerprint,
          documentUrl: oldDocumentUrl,
          scopedDb,
        });
        expect((await readFetchState(id))?.documentFetchRequestedAt).toBeNull();

        const currentTextRevisionFingerprint =
          await textRevisionFingerprintFor(id);
        await recordDocumentFetchRequest({
          decisionId: id,
          textRevisionFingerprint: currentTextRevisionFingerprint,
          documentUrl: expectedCurrentDocumentUrl,
          scopedDb,
        });
        const currentRequest = await readFetchState(id);
        expect(currentRequest?.documentFetchRequestedAt).toBeInstanceOf(Date);
        await recordDocumentFetchRequest({
          decisionId: id,
          textRevisionFingerprint: currentTextRevisionFingerprint,
          documentUrl: expectedCurrentDocumentUrl,
          scopedDb,
        });
        expect((await readFetchState(id))?.documentFetchRequestedAt).toEqual(
          currentRequest?.documentFetchRequestedAt,
        );
      });
    }

    test("one claim at a time; the loser skips instead of downloading", async () => {
      const id = await insertDecision({
        caseNumber: `claim-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/claim.pdf",
      });

      // A reader on one replica and the scheduler on another reach the
      // same decision: exactly one may fetch it.
      expect((await claimDocumentFetch(id, scopedDb)).status).toBe("claimed");
      expect((await claimDocumentFetch(id, scopedDb)).status).toBe("held");

      const afterClaims = await readFetchState(id);
      expect(afterClaims?.documentFetchAttempts).toBe(1);
      expect(afterClaims?.documentFetchAttemptedAt).not.toBeNull();
    });

    test("a claim from a worker that died is reclaimable", async () => {
      const id = await insertDecision({
        caseNumber: `claim-stale-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/claim-stale.pdf",
        documentFetchAttemptedAt: new Date(Date.now() - 60 * 60 * 1000),
        documentFetchAttempts: 1,
      });

      expect((await claimDocumentFetch(id, scopedDb)).status).toBe("claimed");
      expect((await readFetchState(id))?.documentFetchAttempts).toBe(2);
    });

    test("a decision that already has its document cannot be claimed", async () => {
      const id = await insertDecision({
        caseNumber: `claim-filled-${suffix}`,
        fulltext: "already parsed",
        documentUrl: "https://example.test/claim-filled.pdf",
      });

      expect((await claimDocumentFetch(id, scopedDb)).status).toBe("held");
    });

    test("a trimmed decision is not queued for a fetch it already had", async () => {
      // Canonical storage plus the column trim: the text column is NULL
      // by design and object storage holds the document. Reading NULL as
      // "never fetched" would put the whole drained corpus back in the
      // queue.
      const trimmed = await insertDecision({
        caseNumber: `trimmed-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/trimmed.pdf",
        contentHash: "a-real-content-hash",
      });
      // Written before its document existed: the objects are the empty
      // shapes, so this one is still waiting.
      const emptyObjects = await insertDecision({
        caseNumber: `empty-objects-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/empty-objects.pdf",
        contentHash: EMPTY_CORPUS_CONTENT_HASHES.at(0) ?? "",
      });

      const queue = await loadPendingDocuments({
        scopedDb,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        limit: QUEUE_READ_LIMIT,
      });

      expect(onlyThese(queue, [trimmed, emptyObjects])).toEqual([emptyObjects]);
    });

    test("the store applies only while the claimed source hash holds", async () => {
      const id = await insertDecision({
        caseNumber: `pin-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/pin.pdf",
        sourceHash: "hash-at-claim",
      });
      const document = {
        fulltext: "Rozsudok\n\nOdôvodnenie:\n\nText.",
        documentAst: parsedAst,
        sections: [],
      };

      const decision = await claimFor(id);

      // The source refreshed the decision while the document was being
      // fetched, so what was parsed describes a row that no longer
      // exists in that form.
      await db
        .update(caseLawDecisions)
        .set({ sourceHash: "hash-after-refresh" })
        .where(eq(caseLawDecisions.id, id));

      (
        await storeBackfilledDocument({
          decision,
          document,
          scopedDb,
        })
      ).unwrap();

      expect(
        (
          await db.query.caseLawDecisions.findFirst({
            where: { id: { eq: id } },
            columns: { fulltext: true },
          })
        )?.fulltext,
      ).toBeNull();

      await db
        .update(caseLawDecisions)
        .set({
          documentFetchAttemptedAt: new Date(Date.now() - 60 * 60 * 1000),
        })
        .where(eq(caseLawDecisions.id, id));

      // Fetched again against the row as it now stands, the same
      // document stores.
      (
        await storeBackfilledDocument({
          decision: await claimFor(id),
          document,
          scopedDb,
        })
      ).unwrap();

      expect(
        (
          await db.query.caseLawDecisions.findFirst({
            where: { id: { eq: id } },
            columns: { fulltext: true },
          })
        )?.fulltext,
      ).toContain("Odôvodnenie");
    });

    test("the claim carries the source hash the store has to pin", async () => {
      const id = await insertDecision({
        caseNumber: `claim-hash-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/claim-hash.pdf",
        sourceHash: "hash-at-claim",
      });

      const claim = await claimDocumentFetch(id, scopedDb);

      expect(claim.status).toBe("claimed");
      if (claim.status !== "claimed") {
        throw new Error("expected claimed snapshot");
      }
      expect(claim.decision).toMatchObject({
        id,
        sourceHash: "hash-at-claim",
        documentUrl: "https://example.test/claim-hash.pdf",
      });
      expect(claim.attempts).toBe(1);
    });

    test("a run just attempted is left alone until its cooldown passes", async () => {
      const cooling = await insertDecision({
        caseNumber: `cooldown-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/cooldown.pdf",
        decisionDate: "2026-03-02",
        documentFetchAttemptedAt: new Date(),
        documentFetchAttempts: 1,
      });
      // Same decision date range, but attempted long enough ago.
      const cooled = await insertDecision({
        caseNumber: `cooled-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/cooled.pdf",
        decisionDate: "2026-03-01",
        documentFetchAttemptedAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        documentFetchAttempts: 1,
      });

      const queue = await loadPendingDocuments({
        scopedDb,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        limit: QUEUE_READ_LIMIT,
      });

      expect(onlyThese(queue, [cooling, cooled])).toEqual([cooled]);
    });

    test("a refused decision comes back once its cooldown passes", async () => {
      // What bounds a source answering 403 for the newest page is the
      // cooldown, not the order: each refusal costs one attempt per
      // cooldown. Ordering by attempts on top of that did not bound
      // anything further, it only pushed the retry behind the backlog.
      const refusedIds = await Promise.all(
        [1, 2, 3].map(
          async (n) =>
            await insertDecision({
              caseNumber: `retry-refused-${n}-${suffix}`,
              fulltext: null,
              documentUrl: `https://example.test/refused-${n}.pdf`,
              // Newest decisions, so date order puts them first.
              decisionDate: `2026-08-0${n}`,
              documentFetchAttempts: MAX_PRIORITY_FETCH_ATTEMPTS,
              // Past the longest cooldown, which grows with attempts.
              documentFetchAttemptedAt: new Date(
                Date.now() - 5 * 24 * 60 * 60 * 1000,
              ),
            }),
        ),
      );
      const untried = await insertDecision({
        caseNumber: `retry-untried-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/untried.pdf",
        decisionDate: "2026-01-01",
      });

      const queue = await loadPendingDocuments({
        scopedDb,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        limit: QUEUE_READ_LIMIT,
      });

      // Newest first, whatever each has already cost: the cooled
      // refusals, then the older untried decision.
      expect(onlyThese(queue, [...refusedIds, untried])).toEqual([
        ...refusedIds.toReversed(),
        untried,
      ]);
    });

    test("requested decisions come first, then the newest of the rest", async () => {
      const requestedLater = await insertDecision({
        caseNumber: `priority-requested-late-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/requested-late.pdf",
        decisionDate: "2020-01-01",
        documentFetchRequestedAt: new Date("2026-07-20T10:00:00.000Z"),
      });
      const requestedFirst = await insertDecision({
        caseNumber: `priority-requested-early-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/requested-early.pdf",
        decisionDate: "2019-01-01",
        documentFetchRequestedAt: new Date("2026-07-19T10:00:00.000Z"),
      });
      const newest = await insertDecision({
        caseNumber: `priority-newest-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/newest.pdf",
        decisionDate: "2026-07-01",
      });
      const older = await insertDecision({
        caseNumber: `priority-older-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/older.pdf",
        decisionDate: "2026-06-01",
      });
      // Requested, but out of retries: back to the date-ordered tier.
      const exhausted = await insertDecision({
        caseNumber: `priority-exhausted-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/exhausted.pdf",
        decisionDate: "2026-05-01",
        documentFetchRequestedAt: new Date("2026-07-18T10:00:00.000Z"),
        documentFetchAttempts: MAX_PRIORITY_FETCH_ATTEMPTS,
      });

      const expected = [
        requestedFirst,
        requestedLater,
        newest,
        older,
        exhausted,
      ];
      const queue = await loadPendingDocuments({
        scopedDb,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        limit: QUEUE_READ_LIMIT,
      });

      expect(onlyThese(queue, expected)).toEqual(expected);
    });

    test("a keyset cursor resumes after the decision it names", async () => {
      const first = await insertDecision({
        caseNumber: `cursor-first-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/cursor-first.pdf",
        decisionDate: "2026-04-02",
      });
      const second = await insertDecision({
        caseNumber: `cursor-second-${suffix}`,
        fulltext: null,
        documentUrl: "https://example.test/cursor-second.pdf",
        decisionDate: "2026-04-01",
      });

      const page = await loadRemainingDocuments({
        scopedDb,
        sourceId,
        limit: QUEUE_READ_LIMIT,
        after: { decisionDate: "2026-04-02", id: first },
      });

      expect(onlyThese(page, [first, second])).toEqual([second]);
    });

    describe("one decision's failure", () => {
      const PUBLISHER_URL =
        "https://obcan.justice.sk/content/public/item/0b7e8a8e-2f55-4b5a-9d5e-2f3f6d1c0a11";

      const fetchWith = async (
        id: SafeId<"caseLawDecision">,
        answer: () => Promise<Response>,
      ) =>
        await fetchDecisionDocument({
          publisherGate: getPublisherRequestGate(),
          rawStorage: memorySkDocumentRawStorage().storage,
          decisionId: id,
          fetchDocument: async () => readOfResponse(await answer()),
          // These cases settle a failed download; nothing is stored to measure.
          checkRetention: () => undefined,
          scopedDb,
          signal: new AbortController().signal,
        });

      const insertPending = async (
        label: string,
        documentFetchAttempts = 0,
      ): Promise<SafeId<"caseLawDecision">> =>
        await insertDecision({
          caseNumber: `failure-${label}-${suffix}`,
          fulltext: null,
          documentUrl: PUBLISHER_URL,
          documentFetchAttempts,
        });

      test("buffered decisions use the claimed URL and metadata for every old response", async () => {
        const pdf = new PdfFixture();
        pdf
          .addPage({ size: "letter" })
          .drawText("Current decision text", { x: 72, y: 720, size: 12 });
        const bytes = pdf.bytes();
        const oldPdf = new PdfFixture();
        oldPdf
          .addPage({ size: "letter" })
          .drawText("Old decision text", { x: 72, y: 720, size: 12 });
        const oldBytes = oldPdf.bytes();
        const currentUrl = PUBLISHER_URL.replace("0b7e8a8e", "1b7e8a8e");
        for (const oldStatus of [200, 404]) {
          const label = `buffered-${oldStatus}`;
          const id = await insertDecision({
            caseNumber: `${label}-${suffix}`,
            fulltext: null,
            documentUrl: PUBLISHER_URL,
            sourceHash: "source-v1",
          });
          const buffered = await db.query.caseLawDecisions.findFirst({
            where: { id: { eq: id } },
          });
          if (buffered === undefined) {
            throw new Error("expected buffered decision");
          }
          const metadata = {
            caseNumber: `current-${suffix}-${oldStatus}`,
            ecli: "ECLI:SK:OSBA1:2026:1234567890.1",
            court: "Current court",
            country: "SVK",
            decisionDate: "2026-06-01",
            decisionType: "ROZSUDOK",
          };
          await db
            .update(caseLawDecisions)
            .set({
              ...metadata,
              documentUrl: currentUrl,
              metadata: { judge: "TEST", identifikacneCislo: "1234567890" },
              sourceHash: "source-v2",
            })
            .where(eq(caseLawDecisions.id, buffered.id));
          expect(buffered.documentUrl).not.toBe(currentUrl);
          expect(buffered.caseNumber).not.toBe(metadata.caseNumber);
          const urls: string[] = [];
          const checked: Parameters<SkDocumentRetentionCheck>[0][] = [];
          const outcome = await fetchDecisionDocument({
            publisherGate: getPublisherRequestGate(),
            rawStorage: memorySkDocumentRawStorage().storage,
            decisionId: buffered.id,
            checkRetention: (input) => {
              checked.push(input);
            },
            fetchDocument: async (url) => {
              urls.push(url.href);
              return readOfResponse(
                url.href === currentUrl
                  ? new Response(bytes)
                  : new Response(oldStatus === 200 ? oldBytes : null, {
                      status: oldStatus,
                    }),
              );
            },
            scopedDb,
            signal: new AbortController().signal,
          });
          expect(urls).toEqual([currentUrl]);
          expect(outcome.status).toBe("filled");
          if (outcome.status !== "filled") {
            throw new Error("expected current document");
          }
          expect(outcome.document.fulltext).toContain("Current decision text");
          expect(outcome.document.fulltext).not.toContain("Old decision text");
          expect(outcome.document.documentAst.metadata).toMatchObject({
            caseNumber: metadata.caseNumber,
            ecli: metadata.ecli,
            court: metadata.court,
            decisionDate: metadata.decisionDate,
            decisionType: metadata.decisionType,
          });
          const stored = await db.query.caseLawDecisions.findFirst({
            where: { id: { eq: id } },
            columns: {
              fulltext: true,
              sourceHash: true,
              sourceRawS3Key: true,
              sourceRawContentType: true,
            },
          });
          expect(stored).toEqual({
            fulltext: outcome.document.fulltext,
            sourceHash: "source-v2",
            sourceRawS3Key: expect.any(String),
            sourceRawContentType: "application/vnd.stella.case-law-raw+json",
          });
          // The stored document is measured against the bytes it came from.
          expect(checked).toHaveLength(1);
          expect(checked[0]?.decision).toMatchObject({
            caseNumber: metadata.caseNumber,
            judge: "TEST",
            identifikacneCislo: "1234567890",
          });
          expect(checked[0]?.pdfBytes).toEqual(new Uint8Array(bytes));
          expect(checked[0]?.blocks).toEqual(
            outcome.document.documentAst.blocks,
          );
        }
      });

      test("an unreadable download parks the decision instead of throwing", async () => {
        const id = await insertPending("unparseable");

        const outcome = await fetchWith(
          id,
          async () =>
            await Promise.resolve(
              new Response(new TextEncoder().encode("%PDF-1.7 not a pdf")),
            ),
        );

        expect(outcome).toEqual({
          status: "parked",
          failure: DOCUMENT_FETCH_FAILURE.UNPARSEABLE,
          detail: "UnreadableCourtPdfError",
        });
        const row = await readFetchState(id);
        expect(row?.documentFetchAttempts).toBe(MAX_DOCUMENT_FETCH_ATTEMPTS);
        // Still pending: a parser fix and a requeue can still read it.
        const [text] = await db
          .select({
            fulltext: caseLawDecisions.fulltext,
            sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
            sourceRawContentType: caseLawDecisions.sourceRawContentType,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id));
        expect(text?.fulltext).toBeNull();
        expect(text?.sourceRawS3Key).toEqual(expect.any(String));
        expect(text?.sourceRawContentType).toBe(
          "application/vnd.stella.case-law-raw+json",
        );
      });

      /** A body one byte over the ceiling that starts with `head`. */
      const oversizedBody = (head: string): Uint8Array => {
        const bytes = new Uint8Array(MAX_DOCUMENT_PDF_BYTES + 1);
        bytes.set(new TextEncoder().encode(head));
        return bytes;
      };

      test("a PDF over the byte ceiling parks the decision with nothing stored", async () => {
        const id = await insertPending("too-large");

        const outcome = await fetchWith(
          id,
          async () =>
            await Promise.resolve(new Response(oversizedBody("%PDF-1.7\n"))),
        );

        expect(outcome).toEqual({
          status: "parked",
          failure: DOCUMENT_FETCH_FAILURE.TOO_LARGE,
          detail: `over-${MAX_DOCUMENT_PDF_BYTES}-bytes`,
        });
        const row = await readFetchState(id);
        expect(row?.documentFetchAttempts).toBe(MAX_DOCUMENT_FETCH_ATTEMPTS);
        const [stored] = await db
          .select({ fulltext: caseLawDecisions.fulltext })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id));
        expect(stored).toEqual({ fulltext: null });
      });

      test("a body over the byte ceiling that is not a PDF throws as any non-PDF body does", async () => {
        const id = await insertPending("too-large-html");

        const outcome = await fetchWith(
          id,
          async () =>
            await Promise.resolve(
              new Response(oversizedBody("<!doctype html><title>error")),
            ),
        )
          .then((value: unknown) => ({ resolved: value }))
          .catch((error: unknown) => error);

        expect(outcome).toBeInstanceOf(SkDocumentNonPdfError);
        const row = await readFetchState(id);
        expect(row?.documentFetchAttempts).toBeLessThan(
          MAX_DOCUMENT_FETCH_ATTEMPTS,
        );
      });

      test("a refused download defers the decision behind its own cooldown", async () => {
        const id = await insertPending("refused");

        const outcome = await fetchWith(
          id,
          async () =>
            await Promise.resolve(new Response(null, { status: 400 })),
        );

        expect(outcome).toEqual({
          status: "deferred",
          failure: DOCUMENT_FETCH_FAILURE.PUBLISHER_STATUS,
          detail: "http-400",
        });
        const queue = await loadPendingDocuments({
          scopedDb,
          adapterKey: ADAPTER_KEYS.SK_COURTS,
          limit: QUEUE_READ_LIMIT,
        });
        expect(onlyThese(queue, [id])).toEqual([]);
      });

      test("the attempt that reaches the threshold parks the decision", async () => {
        const id = await insertPending(
          "last-attempt",
          MAX_DOCUMENT_FETCH_ATTEMPTS - 1,
        );

        const outcome = await fetchWith(
          id,
          async () =>
            await Promise.resolve(
              new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    controller.error(
                      Object.assign(new TypeError("reset"), {
                        code: "ECONNRESET",
                      }),
                    );
                  },
                }),
              ),
            ),
        );

        expect(outcome).toEqual({
          status: "parked",
          failure: DOCUMENT_FETCH_FAILURE.NETWORK,
          detail: "TypeError:ECONNRESET",
        });
      });

      test("a publisher asking the walk to slow down still throws", async () => {
        const id = await insertPending("throttled");

        const outcome = fetchWith(
          id,
          async () =>
            await Promise.resolve(new Response(null, { status: 429 })),
        );

        expect(await rejectionOf(outcome)).toBeInstanceOf(AdapterFetchError);
      });
    });

    describe("a refusal of the whole source", () => {
      const heldSource = async () => {
        const [source] = await db
          .insert(caseLawSources)
          .values({
            adapterKey: `sk-drain-hold-${Bun.randomUUIDv7()}`,
            name: "Document hold test",
          })
          .returning({ id: caseLawSources.id });
        if (!source) {
          throw new Error("expected source row");
        }
        probeSources.push(source.id);
        return source.id;
      };

      /** The walk's own processor over a publisher that answers as told. */
      const drainWith = async (
        answer: () => Response,
        run: (
          drain: (
            id: SafeId<"caseLawDecision">,
          ) => Promise<Result<DecisionDocumentOutcome, unknown>>,
          asked: () => number,
        ) => Promise<void>,
      ) => {
        let asked = 0;
        const processDocument =
          DEFERRED_DOCUMENT_PROCESSORS[ADAPTER_KEYS.SK_COURTS]();
        // What a turn stores is there for the next one.
        const { storage: rawStorage } = memorySkDocumentRawStorage();
        const { redis } = publisherGateRedisFixture(
          () => Temporal.Now.instant().epochMilliseconds,
        );
        await withTestFetch(
          asFetchMock(async () => {
            asked += 1;
            return await Promise.resolve(answer());
          }),
          async () => {
            await run(
              async (decisionId) =>
                // A new gate for each turn: only the stored hold can stop it.
                await withPublisherGateFixture(
                  { redis: () => redis, sleep: async () => undefined },
                  async () =>
                    await processDocument({
                      publisherGate: getPublisherRequestGate(),
                      rawStorage,
                      decisionId,
                      scopedDb,
                      signal: new AbortController().signal,
                    }),
                ),
              () => asked,
            );
          },
        );
      };

      const pendingIn = async (
        source: SafeId<"caseLawSource">,
        label: string,
      ) =>
        await insertDecision({
          caseNumber: `hold-${label}-${Bun.randomUUIDv7()}`,
          fulltext: null,
          documentUrl: `https://obcan.justice.sk/content/public/item/${Bun.randomUUIDv7()}`,
          sourceId: source,
        });

      const storedHold = async (source: SafeId<"caseLawSource">) =>
        await readStoredPublisherHold({ db, sourceId: source });

      /** The outcome a turn returned; a turn that failed fails the test. */
      const outcomeOf = (
        result: Result<DecisionDocumentOutcome, unknown>,
      ): DecisionDocumentOutcome =>
        Result.isOk(result)
          ? result.value
          : panic(`The turn failed: ${String(result.error)}`);

      /** Let the document's own cooldown pass. */
      const makeDue = async (id: SafeId<"caseLawDecision">) =>
        await db
          .update(caseLawDecisions)
          .set({ documentFetchAttemptedAt: null })
          .where(eq(caseLawDecisions.id, id));

      test("the drain holds after two refused documents across a stored judgment and an absence", async () => {
        const source = await heldSource();
        const first = await pendingIn(source, "first");
        const goodText = "Súd návrh zamieta.";
        const stored = await insertDecision({
          sourceId: source,
          caseNumber: "6 C 194/2025",
          fulltext: goodText,
          documentUrl:
            "https://obcan.justice.sk/content/public/item/0b7e8a8e-2f55-4b5a-9d5e-2f3f6d1c0a11",
        });
        const missing = await pendingIn(source, "missing");
        const second = await pendingIn(source, "second");
        const next = await pendingIn(source, "next");
        const statuses = [403, 404, 451];
        await drainWith(
          () => new Response(null, { status: statuses.shift() ?? 500 }),
          async (drain, asked) => {
            expect(outcomeOf(await drain(first)).status).toBe(
              "publisher-refused",
            );
            expect(await storedHold(source)).toBeUndefined();
            expect(outcomeOf(await drain(stored)).status).toBe("claimed");
            expect(asked()).toBe(1);
            expect(outcomeOf(await drain(missing)).status).toBe("unavailable");
            expect(outcomeOf(await drain(second)).status).toBe(
              "publisher-held",
            );
            const untilMs =
              (await storedHold(source)) ?? panic("The refusal stored no hold");
            expect(outcomeOf(await drain(next))).toEqual({
              status: "publisher-held",
              untilMs,
            });
            expect(asked()).toBe(3);
            expect((await readFetchState(next))?.documentFetchAttempts).toBe(0);
            expect(
              await db.query.caseLawDecisions.findFirst({
                where: { id: { eq: stored } },
                columns: { fulltext: true },
              }),
            ).toEqual({ fulltext: goodText });
          },
        );
      });

      test.each([401, 403, 451])(
        "an HTTP %d for one document parks it after two and never holds the source",
        async (status) => {
          const source = await heldSource();
          const refused = await pendingIn(source, "refused");
          const next = await pendingIn(source, "next");
          let answer: number = status;
          await drainWith(
            () => new Response(null, { status: answer }),
            async (drain, asked) => {
              // Not held, so the outcome reaches the walk, which backs off.
              const unheld = {
                status: "publisher-refused",
                refusal: expect.any(AdapterFetchError),
              } as const;
              expect(outcomeOf(await drain(refused))).toEqual(unheld);
              expect(await storedHold(source)).toBeUndefined();
              expect(
                (await readFetchState(refused))?.documentFetchAttempts,
              ).toBe(MAX_DOCUMENT_FETCH_ATTEMPTS - 1);

              answer = 404;
              expect(outcomeOf(await drain(next))).toEqual({
                status: "unavailable",
              });
              expect(asked()).toBe(2);

              answer = status;
              await makeDue(refused);
              expect(outcomeOf(await drain(refused))).toEqual(unheld);
              expect(
                (await readFetchState(refused))?.documentFetchAttempts,
              ).toBe(MAX_DOCUMENT_FETCH_ATTEMPTS);
              expect(await storedHold(source)).toBeUndefined();
            },
          );
        },
      );

      test.each([
        {
          refusal: "a 429 without Retry-After",
          answer: () => new Response(null, { status: 429 }),
          holdMs: PUBLISHER_REFUSAL_BASE_HOLD_MS,
        },
        {
          refusal: "a 429 with Retry-After",
          answer: () =>
            new Response(null, {
              status: 429,
              headers: { "Retry-After": "7200" },
            }),
          holdMs: 7_200_000,
        },
        {
          refusal: "a challenge page",
          answer: () =>
            new Response(
              '<html><script src="/_Incapsula_Resource"></script></html>',
              {
                headers: { "Content-Type": "text/html" },
              },
            ),
          holdMs: PUBLISHER_REFUSAL_BASE_HOLD_MS,
        },
      ])(
        "$refusal stops the walk once, and parks its document after two",
        async ({ answer, holdMs }) => {
          const source = await heldSource();
          const first = await pendingIn(source, "first");
          const next = await pendingIn(source, "next");
          const startedAt = await readDatabaseNowMs({ db, sourceId: source });
          await drainWith(answer, async (drain, asked) => {
            const refused = outcomeOf(await drain(first));
            const untilMs =
              (await storedHold(source)) ?? panic("The refusal stored no hold");
            expect(untilMs).toBeGreaterThanOrEqual(startedAt + holdMs);
            expect(untilMs).toBeLessThan(startedAt + holdMs + 60_000);
            expect(refused).toEqual({ status: "publisher-held", untilMs });
            expect(asked()).toBe(1);

            expect(outcomeOf(await drain(next))).toEqual({
              status: "publisher-held",
              untilMs,
            });
            expect(asked()).toBe(1);
            expect((await readFetchState(next))?.documentFetchAttempts).toBe(0);
            expect((await readFetchState(first))?.documentFetchAttempts).toBe(
              MAX_DOCUMENT_FETCH_ATTEMPTS - 1,
            );

            await elapsePublisherHold({ db, sourceId: source });
            await makeDue(first);
            expect(outcomeOf(await drain(first))).toMatchObject({
              status: "publisher-held",
            });
            expect(asked()).toBe(2);
            expect((await readFetchState(first))?.documentFetchAttempts).toBe(
              MAX_DOCUMENT_FETCH_ATTEMPTS,
            );
          });
        },
      );

      test.each([503, 408])(
        "an HTTP %d is no refusal and holds nothing",
        async (status) => {
          const source = await heldSource();
          const id = await pendingIn(source, "unreachable");
          await drainWith(
            () => new Response(null, { status }),
            async (drain) => {
              const result = await drain(id);
              expect(Result.isError(result) && result.error).toBeInstanceOf(
                AdapterFetchError,
              );
            },
          );
          expect(await storedHold(source)).toBeUndefined();
        },
      );
    });
  });
}
