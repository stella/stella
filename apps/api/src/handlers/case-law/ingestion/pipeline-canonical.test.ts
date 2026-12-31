import { Result } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import type { SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { PL_COURTS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-courts.metadata-urls";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  approveMetadataUrls,
  rehydrateMetadataUrls,
} from "@stll/case-law-ingestion-core/metadata-urls";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisionFallbackIdentities,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
} from "@/api/db/schema";
import { coeEchrAdapter } from "@/api/handlers/case-law/ingestion/adapters/coe-echr";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { runIngestionPipeline as runIngestionPipelineWithDependencies } from "@/api/handlers/case-law/ingestion/pipeline";
import { caseLawCanonicalPayload } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { processDecision as processDecisionWithDependencies } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  splitStoredDecisionTextMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { DatabaseError, TimeoutError } from "@/api/lib/errors/tagged-errors";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  CorpusPackError,
  decodePackFooter,
} from "@/api/lib/legal-search/corpus-pack";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import * as realCorpusStorage from "@/api/lib/legal-search/corpus-storage";
import {
  partialObservationFromMetadata,
  sanitizeResult,
} from "@/api/lib/legal-search/ingestion-normalization";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { executeChangingNothing } from "@/api/tests/helpers/decision-resolution-snapshot-double";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

beforeEach(() => {
  putPacksMock.mockReset();
  putPacksMock.mockImplementation(putPacksDefault);
});

/**
 * `canonical` storage mode moves the payload out of Postgres, so what a
 * type cannot check is the ordering: the row and durable upload intent must
 * exist before external I/O, and the row may only point at a pack's members
 * after that pack is durable.
 */

/** Ordered log of the side effects under test, across S3 and the DB. */
/** A pack that does not decode fails the test rather than a case in it. */
const unwrapPackFooter = (
  decoded: Awaited<ReturnType<typeof decodePackFooter>>,
): Awaited<ReturnType<typeof decodePackFooter>> extends Result<
  infer Footer,
  unknown
>
  ? Footer
  : never => {
  if (Result.isError(decoded)) {
    throw decoded.error;
  }
  return decoded.value;
};

const events: string[] = [];
const registeredMembers: Record<string, unknown>[] = [];
const insertedRows: Record<string, unknown>[] = [];
/** Fallback identity aliases the row writes reserved, read back as owners. */
const reservedFallbackAliases: Record<string, unknown>[] = [];
const updatedDecisionRows: Record<string, unknown>[] = [];

/** Every pack the batches under test handed to the transfer. */
const transferredPacks: EncodedPack[] = [];

/** The documents a pack carries members for, in the order it carries them. */
const packedDocumentIds = (pack: EncodedPack): string[] => [
  ...new Set(pack.entries.map(({ member }) => member.documentId)),
];

// The double fakes only the transfer. The batch still runs the real
// redundancy decision and encodes a real pack, so a payload the planner
// refuses contributes no member here for the same reason it would in
// production, not because a fixture said so.
const putPacksDefault = async ({
  packs,
}: Parameters<typeof putCorpusPacks>[0]): Promise<
  Result<void, CorpusPackError>
> => {
  for (const pack of packs) {
    transferredPacks.push(pack);
    events.push(`corpus-pack:${packedDocumentIds(pack).join(",")}`);
  }
  return await Promise.resolve(Result.ok(undefined));
};
const putPacksMock = mock(putPacksDefault);

/** A transfer that fails the way an unreachable bucket does. */
const failTheTransfer = () => {
  putPacksMock.mockImplementationOnce(async () => {
    events.push("corpus-pack-failed");
    return await Promise.resolve(
      Result.err(new CorpusPackError({ message: "bucket unreachable" })),
    );
  });
};

/** Row updates that repointed the mirror at durable payloads. */
const settledDecisionRows = () =>
  updatedDecisionRows.filter(
    (updated) => updated["corpusMirrorStatus"] === "settled",
  );

const corpusDependencies = {
  mode: "canonical",
  transfer: {
    layout: "packs",
    putPacks: putPacksMock,
    writeObjects: refuseObjectWrites,
  },
} satisfies CaseLawCorpusDependencies;

const processDecision = async (
  options: Parameters<typeof processDecisionWithDependencies>[0],
) =>
  await processDecisionWithDependencies({
    ...options,
    corpus: corpusDependencies,
  });

const runIngestionPipeline = async (
  options: Parameters<typeof runIngestionPipelineWithDependencies>[0],
) =>
  await runIngestionPipelineWithDependencies({
    ...options,
    corpus: corpusDependencies,
  });

const originalCzNsFetchPage = czNsAdapter.fetchPage;

const testSourceLease = (
  source: typeof caseLawSources.$inferSelect,
  publisherHeldUntilMs?: number,
): CaseLawSourceIngestionLease => ({
  beforeDatabaseMark: async () => undefined,
  beforeRemoteEffect: async (effect) => await effect(),
  leaseToken: createSafeId<"caseLawSourceIngestionLease">(),
  publisherHeldUntilMs,
  purpose: "ingestion",
  release: async () => undefined,
  source,
});

let persistedAdapterKey: string = "canonical-unregistered-fixture";
let persistedCursor: string | null | undefined;
/**
 * How the decision insert behaves. `fault` is an unambiguous failure;
 * `timeout` is the transaction bound firing, which abandons rather than
 * cancels the statement and so proves nothing about whether it committed.
 */
let rowWrite: "ok" | "fault" | "timeout" = "ok";
/** The source every decision here is observed by and stored under. */
const SOURCE_ID = createSafeId<"caseLawSource">();
/** The row the dedup lookup finds; undefined makes this a new decision. */
let existingDecision:
  (Record<string, unknown> & { hasStoredDocument: boolean }) | undefined;
/** Whether the observation still owns the mirror when it settles. */
let mirrorSettlementApplied = true;
let intentStatus: "active" | "cleanup" = "active";

afterEach(() => {
  czNsAdapter.fetchPage = originalCzNsFetchPage;
  events.length = 0;
  registeredMembers.length = 0;
  insertedRows.length = 0;
  reservedFallbackAliases.length = 0;
  updatedDecisionRows.length = 0;
  transferredPacks.length = 0;
  persistedAdapterKey = "canonical-unregistered-fixture";
  persistedCursor = undefined;
  rowWrite = "ok";
  existingDecision = undefined;
  mirrorSettlementApplied = true;
  intentStatus = "active";
  putPacksMock.mockClear();
});

const decision: IngestionResult = plainTextIngestionResult({
  caseNumber: "X/1/2026",
  // A directory court under its official name, so the write boundary stores
  // the name as given.
  court: "Najvyšší súd Slovenskej republiky",
  country: "SVK",
  language: "sk",
  fulltext: "Rozhodnutie o veci samej.",
  metadata: {},
  textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  rawHash: "raw-hash",
  documentAst: {},
});

/**
 * The object-keyed write a row settled before packs existed, and the content
 * hash `decision`'s payload settles under either way. Derived with the same
 * functions the pipeline uses so the fixture cannot drift from what
 * production would store.
 */
const recordedCorpusWrite = (documentId: string) => {
  const contentHash = realCorpusStorage.corpusContentHash(
    caseLawCanonicalPayload(sanitizeResult(decision).unwrap()).unwrap(),
  );
  return {
    ...realCorpusStorage.corpusKeys({
      documentId,
      jurisdiction: decision.country,
      contentHash,
    }),
    contentHash,
  };
};

/** The decision this pass works on: the row it inserted, or the one it found. */
const processedDecisionId = () =>
  insertedRows.at(-1)?.["id"] ?? existingDecision?.["id"];

const dialect = new PgDialect();

/**
 * The raw statements the pipeline runs beside the decision row, answered as
 * a database would when they change nothing. The transitions owner's
 * statement always returns its one aggregate row (zero rows, no sampled
 * keys), the reservation's share lock the decision it holds, and the
 * resolution snapshot one row per declared decision; every other statement
 * here returns no rows.
 */
const executedNothing = async (statement: SQLWrapper | string) => {
  const text =
    typeof statement === "string"
      ? statement
      : dialect.sqlToQuery(statement.getSQL()).sql;
  if (/\bAS sampled\b/u.test(text)) {
    return [{ count: 0, sampled: [] }];
  }
  if (/\bredacted_at IS NULL\b[^;]*\bFOR SHARE$/u.test(text)) {
    // The batch reserves by locking every decision it packs and keeping the
    // ones no redaction has claimed.
    return [{ id: processedDecisionId() }];
  }
  return await executeChangingNothing(statement);
};

/**
 * Minimal transaction double covering the insert path: the dedup lookup,
 * the slug-collision scan, the decision insert, the batch's reservation of
 * every decision it packs, and the source-cursor update the pipeline runs at
 * the end of a cycle.
 */
const scopedDb: ScopedDb = async (callback) => {
  const tx = {
    // The citation-graph statements the pipeline runs in the same
    // transaction are raw SQL; this suite asserts the decision row, so
    // each is accepted and reports nothing changed.
    execute: executedNothing,
    query: {
      // drizzle's relational API returns undefined for a miss.
      caseLawDecisions: {
        findFirst: async () => await Promise.resolve(existingDecision),
        findMany: async () =>
          await Promise.resolve(
            existingDecision === undefined ? [] : [existingDecision],
          ),
      },
    },
    select: (selection: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const rows = async () => {
          if (table === caseLawSources && "adapterKey" in selection) {
            return [{ adapterKey: persistedAdapterKey }];
          }
          if (table === caseLawSources && "sourceDescriptor" in selection) {
            return [
              {
                sourceId:
                  insertedRows.at(0)?.["sourceId"] ??
                  existingDecision?.["sourceId"],
                sourceDescriptor: null,
              },
            ];
          }
          if (table === caseLawCorpusUploadIntents) {
            // Every read here asks for active reservations.
            return intentStatus === "active" ? [{ id: "intent-id" }] : [];
          }
          if (table === caseLawDecisionIdentifiers) {
            return [];
          }
          if (table === caseLawDecisionFallbackIdentities) {
            return reservedFallbackAliases.map((alias) => ({
              id: alias["decisionId"],
            }));
          }
          if (table === caseLawDecisions && "citationKey" in selection) {
            return existingDecision
              ? [
                  {
                    country: decision.country,
                    court: decision.court,
                    courtId: null,
                    ecli: null,
                    ...existingDecision,
                    storedCaseNumber: existingDecision["caseNumber"],
                    holdsDocument: false,
                  },
                ]
              : [];
          }
          if ("holdsDocument" in selection) {
            // The document-less payload guard: the row holds no document,
            // and this refresh's empty payload differs from what it holds.
            return [{ holdsDocument: false, differs: true }];
          }
          if ("decisionId" in selection && "sections" in selection) {
            const row = { ...existingDecision, ...insertedRows.at(-1) };
            for (const patch of updatedDecisionRows) {
              Object.assign(row, patch);
            }
            return [
              {
                decisionId: processedDecisionId(),
                text: row["textS3Key"] ?? null,
                sections: row["normalizedS3Key"] ?? null,
                ast: row["astS3Key"] ?? null,
                raw: row["sourceRawS3Key"] ?? null,
              },
            ];
          }
          if ("id" in selection && "sections" in selection) {
            // The reservation reads the pointers of the decision it locked.
            return [
              {
                id: processedDecisionId(),
                text: existingDecision?.["textS3Key"] ?? null,
                sections: existingDecision?.["normalizedS3Key"] ?? null,
                ast: existingDecision?.["astS3Key"] ?? null,
              },
            ];
          }
          if ("redactedAt" in selection) {
            return [{ redactedAt: null }];
          }
          if ("id" in selection) {
            return [{ id: "decision-id" }];
          }
          return [];
        };
        if (table === caseLawDecisionIdentifiers) {
          return { where: rows };
        }
        if (table === caseLawCorpusPackRefs) {
          return {
            leftJoin: () => ({
              where: async () =>
                registeredMembers.filter(
                  (member) => member["decisionId"] === processedDecisionId(),
                ),
            }),
          };
        }
        if (table === corpusIndexGenerations) {
          // The generation registry, read whole and in generation order: no
          // generation is registered, so nothing is projected.
          return {
            where: () => ({ orderBy: () => ({ limit: async () => [] }) }),
          };
        }
        return {
          innerJoin: () => ({
            where: () => ({ limit: () => ({ for: rows }) }),
          }),
          // Awaited directly by the pack reference recorder's pointer read.
          where: (): unknown =>
            Object.assign(rows(), {
              limit: rows,
              // The single-row fences chain `.limit(1)` onto the lock.
              for: (): unknown => Object.assign(rows(), { limit: rows }),
              // Locks over several rows state their order first.
              orderBy: () => ({ for: () => ({ limit: rows }) }),
            }),
        };
      },
    }),
    insert: (table: unknown) => ({
      // A batch reserves its whole page in one statement, so the values are
      // a list wherever more than one decision contributes.
      values: (values: Record<string, unknown> | Record<string, unknown>[]) => {
        const inserted = Array.isArray(values) ? values : [values];
        const outcome = table === caseLawDecisions ? rowWrite : "ok";
        if (outcome === "ok") {
          if (table === caseLawDecisions) {
            events.push("row-insert");
            insertedRows.push(...inserted);
          } else if (table === caseLawCorpusPackRefs) {
            registeredMembers.push(...inserted);
          } else if (table === caseLawCorpusUploadIntents) {
            events.push("intent-reserve");
          } else if (table === caseLawDecisionFallbackIdentities) {
            reservedFallbackAliases.push(...inserted);
          }
        }
        const returning = async () => {
          if (outcome === "timeout") {
            return await Promise.reject(
              new TimeoutError({
                message: "decision write exceeded deadline",
                label: "ingestion-db-transaction",
                timeoutMs: 10, // timeout under test
              }),
            );
          }
          if (outcome === "fault") {
            return await Promise.reject(
              new DatabaseError({ message: "decision insert rejected" }),
            );
          }
          return await Promise.resolve(
            inserted.map((row) => ({
              id: row["id"],
              decisionId: row["decisionId"],
            })),
          );
        };
        return {
          onConflictDoNothing: () => ({ returning }),
          onConflictDoUpdate: () => ({ returning }),
          returning: async () => await returning(),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (values: { syncCursor?: string | null }) => {
        events.push(
          table === caseLawCorpusUploadIntents
            ? "intent-release"
            : "row-update",
        );
        if (table === caseLawSources && values.syncCursor !== undefined) {
          persistedCursor = values.syncCursor;
        } else if (table === caseLawDecisions) {
          updatedDecisionRows.push(values);
        }
        // The checkpoint helper reads back the compare-and-set winner.
        return {
          where: () => ({
            returning: async () => {
              if (table === caseLawDecisions) {
                // A watermark write here records no read outcome, so its
                // metadata stays as stored.
                return mirrorSettlementApplied
                  ? [
                      {
                        id: "decision-id",
                        metadataChanged: false,
                        citationExtractionVersion: null,
                        reviewExtractionVersion: null,
                      },
                    ]
                  : [];
              }
              return [{ cursor: values.syncCursor ?? null, order: 1n }];
            },
          }),
        };
      },
    }),
    delete: (table: unknown) => ({
      where: () => {
        if (table === caseLawCorpusUploadIntents) {
          events.push("intent-delete");
        }
        return {
          returning: async () =>
            table === caseLawCorpusUploadIntents ? [{ id: "intent-id" }] : [],
        };
      },
    }),
  };

  // The double implements exactly the chains this insert path walks;
  // anything else would throw and fail the test loudly.
  return await callback(transactionDouble(tx));
};

describe("processDecision — canonical storage mode", () => {
  test("reserves before upload and publishes pointers only after it succeeds", async () => {
    const outcome = (
      await processDecision({
        input: decision,
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(outcome).toEqual({
      status: "complete",
      inserted: true,
      searchVectorFailed: false,
    });

    // An unstaged insert first releases any staged reservation another
    // writer left for the decision, so none stays active beside the row.
    expect(events.slice(0, 4)).toEqual([
      "intent-release",
      "row-insert",
      "intent-reserve",
      expect.stringContaining("corpus-pack:"),
    ]);

    const [row] = insertedRows;
    const decisionId = String(row?.["id"]);
    expect(events[3]).toBe(`corpus-pack:${decisionId}`);
    expect(row).toMatchObject({
      fulltext: decision.fulltext,
      corpusMirrorStatus: "pending",
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
      contentHash: null,
    });

    // One pack left the process, and it carries this decision's three
    // payloads — the transfer a page shares, here with a page of one.
    expect(transferredPacks).toHaveLength(1);
    const pack = transferredPacks.at(0) ?? expect.unreachable();
    const footer = unwrapPackFooter(await decodePackFooter(pack.bytes));
    expect(
      footer.members.map(({ documentId, kind }) => ({ documentId, kind })),
    ).toEqual([
      { documentId: decisionId, kind: "text" },
      { documentId: decisionId, kind: "sections" },
      { documentId: decisionId, kind: "ast" },
    ]);

    // One settlement, and it is the last thing to touch the row: the
    // negative form of this assertion is what the failure cases below use.
    expect(settledDecisionRows()).toHaveLength(1);
    const settled = updatedDecisionRows.at(-1) ?? expect.unreachable();
    expect(settled).toMatchObject({
      fulltext: null,
      sections: null,
      documentAst: null,
      contentHash: recordedCorpusWrite(decisionId).contentHash,
      corpusMirrorStatus: "settled",
    });
    // The row addresses members of that pack, not keys of its own.
    for (const column of [
      "textS3Key",
      "normalizedS3Key",
      "astS3Key",
    ] as const) {
      expect(parseCorpusLocation(String(settled[column]))).toMatchObject({
        type: "packed",
        packKey: pack.packKey,
      });
    }
    expect(events.at(-1)).toBe("intent-delete");
  });

  test("keeps a readable pending row when the corpus write fails", async () => {
    failTheTransfer();

    const outcome = (
      await processDecision({
        input: decision,
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(outcome).toEqual({
      status: "retryable",
      inserted: true,
      reason: "corpus-write",
    });
    expect(events).toContain("corpus-pack-failed");
    // Nothing became durable, so nothing may point at it.
    expect(transferredPacks).toEqual([]);
    expect(settledDecisionRows()).toEqual([]);
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows.at(0)).toMatchObject({
      fulltext: decision.fulltext,
      corpusMirrorStatus: "pending",
      contentHash: null,
    });
  });

  test("repairs a pending mirror from a listing-only replay without degrading detail", async () => {
    const fake = startFakeS3();
    try {
      const decisionId = createSafeId<"caseLawDecision">();
      existingDecision = {
        id: decisionId,
        sourceId: SOURCE_ID,
        caseNumber: decision.caseNumber,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        ecli: "ECLI:CZ:TEST:2026:1",
        metadata: { recoveredDetail: true },
        sourceHash: "recovered-detail-hash",
        sourceObservedAt: new Date("2026-07-31T11:00:00.000Z"),
        sourceObservationHash: "first-listing-hash",
        sourceObservationOrder: 1n,
        corpusMirrorStatus: "pending",
        contentHash: null,
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
        redactedAt: null,
        textWithdrawnToken: null,
        textWithdrawnAt: null,
        sourceRawS3Key: "raw/recovered-detail.html",
        sourceRawContentType: "text/html",
        sourceUrl: "https://publisher.example/detail/1",
        fulltext: "Recovered decision text.",
        sections: null,
        documentAst: {},
        hasStoredDocument: true,
      };

      const outcome = (
        await processDecision({
          input: plainTextIngestionResult({
            ...decision,
            fulltext: undefined,
            isListingOnly: true,
            metadata: { listedOnly: true },
            rawHash: "listing-only-replay-hash",
            sourceRaw: "<tr>listing only</tr>",
            sourceRawContentType: "text/html",
          }),
          observationOrder: 2n,
          sourceId: SOURCE_ID,
          scopedDb,
          observedAt: new Date("2026-07-31T12:00:00.000Z"),
        })
      ).unwrap();

      expect(outcome).toEqual({
        status: "complete",
        inserted: true,
        searchVectorFailed: false,
      });
      expect([...fake.objects.values()]).toEqual([
        {
          bytes: new TextEncoder().encode("<tr>listing only</tr>"),
          contentType: "text/html",
        },
      ]);
      // One pack, carrying the repaired decision's members and nothing else.
      expect(transferredPacks).toHaveLength(1);
      expect(
        packedDocumentIds(transferredPacks.at(0) ?? expect.unreachable()),
      ).toEqual([decisionId]);
      expect(updatedDecisionRows[0]).toMatchObject({
        sourceHash: "recovered-detail-hash",
        sourceObservationHash: "listing-only-replay-hash",
        sourceObservationOrder: 2n,
      });
      // The row already holds the payload it is replaying, so the claim does
      // not copy it back in; the pack above carries it from the row.
      for (const column of ["fulltext", "sections", "documentAst"]) {
        expect(updatedDecisionRows[0]).not.toHaveProperty(column);
      }
      expect(updatedDecisionRows[0]).not.toHaveProperty("caseNumber");
      expect(updatedDecisionRows[0]).not.toHaveProperty("metadata");
      expect(updatedDecisionRows[0]).not.toHaveProperty("sourceRawS3Key");
      expect(updatedDecisionRows.at(-1)).toMatchObject({
        corpusMirrorStatus: "settled",
        fulltext: null,
      });
    } finally {
      fake.stop();
    }
  });

  test("keeps the served payload when the failed write was a refresh", async () => {
    // A refresh of a row whose payload columns are NULL has nothing to fall
    // back on: the decision is served from whatever its pointers address.
    // A transfer that failed must therefore leave those pointers alone.
    existingDecision = {
      id: createSafeId<"caseLawDecision">(),
      sourceId: SOURCE_ID,
      caseNumber: decision.caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      metadata: {},
      sourceHash: "older-hash",
      contentHash: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
      hasStoredDocument: false,
      redactedAt: null,
      textWithdrawnToken: null,
      textWithdrawnAt: null,
    };
    failTheTransfer();

    const outcome = (
      await processDecision({
        input: decision,
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(outcome).toMatchObject({
      status: "retryable",
      reason: "corpus-write",
    });
    expect(events).toContain("corpus-pack-failed");
    expect(transferredPacks).toEqual([]);
    expect(settledDecisionRows()).toEqual([]);
  });

  test("retries when an expired upload intent was reclaimed", async () => {
    existingDecision = {
      id: createSafeId<"caseLawDecision">(),
      sourceId: SOURCE_ID,
      caseNumber: decision.caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      metadata: {},
      sourceHash: "older-hash",
      sourceObservedAt: new Date("2026-07-31T11:00:00.000Z"),
      sourceObservationHash: "older-hash",
      sourceObservationOrder: 0n,
      corpusMirrorStatus: "pending",
      redactedAt: null,
      textWithdrawnToken: null,
      textWithdrawnAt: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
      hasStoredDocument: false,
    };
    intentStatus = "cleanup";

    const outcome = (
      await processDecision({
        input: decision,
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(outcome).toEqual({
      status: "retryable",
      inserted: false,
      reason: "corpus-write",
    });
    // The pack goes out before any row settles, so a reclaimed reservation
    // is caught where it matters: the row is never repointed at members this
    // pass no longer owns, and the decision comes back for the next batch.
    expect(settledDecisionRows()).toEqual([]);
  });

  test.each(["&amp;", "&amp;amp;", "%26"])(
    "keeps declared URL scalars through normalization and the row write (%s)",
    async (queryEncoding) => {
      const fake = startFakeS3();
      try {
        const stated = `https://example.org/?a=1${queryEncoding}b=2`;
        const schema = PL_COURTS_METADATA_URL_SCHEMA;
        persistedAdapterKey = ADAPTER_KEYS.PL_COURTS;
        const input = plainTextIngestionResult(
          {
            ...decision,
            country: "POL",
            language: "pl",
            fulltext: undefined,
            sourceRaw: JSON.stringify({ url: stated, invalid: "/relative" }),
            metadata: approveMetadataUrls(
              {
                href: toMetadataUrl(stated, "transport-json"),
                chambers: [
                  {
                    href: toMetadataUrl(stated, "transport-json"),
                    name: "Law &amp; order",
                  },
                  {
                    href: toMetadataUrl("/relative", "transport-json"),
                    name: "Invalid link",
                  },
                ],
                ordinaryText: stated,
              },
              schema,
            ),
          },
          schema,
        );
        const normalized = sanitizeResult(input, schema).unwrap();
        expect(
          sanitizeResult(
            {
              ...normalized,
              ...splitStoredDecisionTextMetadata(normalized.metadata),
            },
            schema,
          ).unwrap().metadata,
        ).toEqual(normalized.metadata);
        const outcome = (
          await processDecision({
            input,
            observationOrder: 1n,
            sourceId: SOURCE_ID,
            scopedDb,
            observedAt: new Date("2026-07-31T12:00:00.000Z"),
          })
        ).unwrap();
        expect(outcome.status).toBe("complete");
        const metadata = insertedRows.at(0)?.["metadata"];
        expect(metadata).toMatchObject({
          href: stated,
          ordinaryText:
            queryEncoding === "%26" ? stated : "https://example.org/?a=1&b=2",
          chambers: [
            { href: stated, name: "Law & order" },
            { name: "Invalid link" },
          ],
          metadataUrlDiagnostics: {
            entries: [{ address: "chambers[1].href", reason: "invalid-url" }],
            overflowCount: 0,
          },
        });
        const serialized = JSON.stringify(metadata);
        const reloaded = rehydrateMetadataUrls(JSON.parse(serialized), schema);
        // The row write owns the partial-observation marker; projection omits it.
        expect({
          value: sanitizeResult(
            plainTextIngestionResult(
              {
                ...input,
                metadata: splitStoredDecisionTextMetadata(reloaded).metadata,
              },
              schema,
            ),
            schema,
          ).unwrap().metadata,
        }).toHaveProperty("value", normalized.metadata);
      } finally {
        fake.stop();
      }
    },
  );

  test("stores nothing and settles null pointers for a metadata-only decision", async () => {
    const outcome = (
      await processDecision({
        // A metadata-first observation: identity fields only, the empty-AST
        // placeholder, no fulltext — the shape a deferred-document adapter
        // returns for every listing row.
        input: plainTextIngestionResult({ ...decision, fulltext: undefined }),
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(outcome).toEqual({
      status: "complete",
      inserted: true,
      searchVectorFailed: false,
    });
    // An empty payload has nothing to store, so nothing is transferred or
    // reserved: the row is written settled, with no pointers, at once.
    expect(transferredPacks).toEqual([]);
    expect(events).not.toContain("intent-reserve");
    expect(updatedDecisionRows).toEqual([]);
    const inserted = insertedRows.at(0);
    expect(inserted).toMatchObject({
      corpusMirrorStatus: "settled",
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
      contentHash: null,
    });
    // Nothing in object storage backs this row, so its Postgres payload
    // columns are what it holds.
    expect(inserted?.["documentAst"]).toEqual(decision.documentAst);
    // A row a reader cannot open is stored unpublished under the packed
    // layout too: the marker is decided by the write that proves the row
    // holds no document, never by where a payload would have lived.
    expect(
      partialObservationFromMetadata(inserted?.["metadata"]),
    ).toMatchObject({
      detail: "listing-only",
    });
  });

  test("leaves a settled row's payload alone when only the publisher page moved", async () => {
    const decisionId = createSafeId<"caseLawDecision">();
    const recorded = recordedCorpusWrite(decisionId);
    existingDecision = {
      id: decisionId,
      sourceId: SOURCE_ID,
      caseNumber: decision.caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      metadata: {},
      // The publisher's raw hash moved (a metadata change) …
      sourceHash: "older-hash",
      sourceObservedAt: new Date("2026-07-31T11:00:00.000Z"),
      sourceObservationHash: "older-hash",
      sourceObservationOrder: 0n,
      // … while the canonical payload the row settled did not.
      corpusMirrorStatus: "settled",
      contentHash: recorded.contentHash,
      textS3Key: recorded.textKey,
      normalizedS3Key: recorded.sectionsKey,
      astS3Key: recorded.astKey,
      hasStoredDocument: true,
      redactedAt: null,
      textWithdrawnToken: null,
      textWithdrawnAt: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
    };

    const outcome = (
      await processDecision({
        input: decision,
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(outcome).toEqual({
      status: "complete",
      inserted: true,
      searchVectorFailed: false,
    });
    // An unchanged payload contributes no member either.
    expect(transferredPacks).toEqual([]);
    // Nor does it touch the row's pointers or copy the document back into
    // the row: the metadata refresh is the only write, and the payload
    // columns are at most held to the trimmed shape canonical settles to.
    expect(updatedDecisionRows).toHaveLength(1);
    const updatedRow = updatedDecisionRows.at(0) ?? {};
    for (const column of ["fulltext", "sections", "documentAst"]) {
      expect(updatedRow[column] ?? null).toBeNull();
    }
    for (const column of [
      "corpusMirrorStatus",
      "textS3Key",
      "normalizedS3Key",
      "astS3Key",
      "contentHash",
    ]) {
      expect(updatedDecisionRows.at(0)).not.toHaveProperty(column);
    }
    expect(updatedDecisionRows.at(0)).toMatchObject({
      sourceHash: decision.rawHash,
    });
    expect(events).not.toContain("intent-reserve");
  });

  test("moves an unchanged payload whose jurisdiction moved", async () => {
    // The corpus keys carry the jurisdiction partition, so the same document
    // restated under another country is not the write the row records: it
    // must land under the new partition rather than be kept where it was.
    const decisionId = createSafeId<"caseLawDecision">();
    const recorded = recordedCorpusWrite(decisionId);
    existingDecision = {
      id: decisionId,
      sourceId: SOURCE_ID,
      caseNumber: decision.caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      metadata: {},
      sourceHash: "older-hash",
      sourceObservedAt: new Date("2026-07-31T11:00:00.000Z"),
      sourceObservationHash: "older-hash",
      sourceObservationOrder: 0n,
      corpusMirrorStatus: "settled",
      contentHash: recorded.contentHash,
      textS3Key: recorded.textKey,
      normalizedS3Key: recorded.sectionsKey,
      astS3Key: recorded.astKey,
      hasStoredDocument: true,
      redactedAt: null,
      textWithdrawnToken: null,
      textWithdrawnAt: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
    };
    // Into a jurisdiction that stores the court as printed, so only the
    // jurisdiction moves.
    const moved = plainTextIngestionResult({ ...decision, country: "POL" });
    // Not vacuous: the payload is the one the row records.
    expect(
      realCorpusStorage.corpusContentHash(
        caseLawCanonicalPayload(sanitizeResult(moved).unwrap()).unwrap(),
      ),
    ).toBe(recorded.contentHash);

    (
      await processDecision({
        input: moved,
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(transferredPacks).toHaveLength(1);
    expect(updatedDecisionRows.at(0)).toMatchObject({
      corpusMirrorStatus: "pending",
    });
  });

  test("a pending mirror settles once and then stops writing", async () => {
    const decisionId = createSafeId<"caseLawDecision">();
    existingDecision = {
      id: decisionId,
      sourceId: SOURCE_ID,
      caseNumber: decision.caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      metadata: {},
      // The publisher did not move; only the mirror is stuck pending, so
      // the source-hash skip must not swallow the settlement.
      sourceHash: decision.rawHash,
      sourceObservedAt: new Date("2026-07-31T11:00:00.000Z"),
      sourceObservationHash: decision.rawHash,
      sourceObservationOrder: 0n,
      corpusMirrorStatus: "pending",
      contentHash: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
      hasStoredDocument: false,
      redactedAt: null,
      textWithdrawnToken: null,
      textWithdrawnAt: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
    };

    const first = (
      await processDecision({
        input: decision,
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(first).toEqual({
      status: "complete",
      inserted: true,
      searchVectorFailed: false,
    });
    // A pending row records no write, so this pass must pack and settle.
    expect(transferredPacks).toHaveLength(1);
    const settled = updatedDecisionRows.at(-1) ?? expect.unreachable();
    expect(settled).toMatchObject({ corpusMirrorStatus: "settled" });

    expect(registeredMembers.length).toBeGreaterThan(0);
    // The next crawl pass sees the row the settle produced — the addresses
    // it wrote, not a recomputation of them; with the source unchanged it
    // advances the watermark and touches no corpus state.
    for (const updated of updatedDecisionRows) {
      Object.assign(existingDecision, updated);
    }
    existingDecision.hasStoredDocument = true;
    events.length = 0;
    transferredPacks.length = 0;

    const second = (
      await processDecision({
        input: decision,
        observationOrder: 2n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T13:00:00.000Z"),
      })
    ).unwrap();

    expect(second).toEqual({
      status: "complete",
      inserted: false,
      kept: "observation",
      changed: false,
      derived: {
        citationExtractionVersion: null,
        reviewExtractionVersion: null,
      },
      rederived: false,
      searchVectorFailed: false,
    });
    expect(events.filter((e) => e.startsWith("corpus-"))).toHaveLength(0);
    expect(transferredPacks).toEqual([]);
    expect(events).not.toContain("intent-reserve");
  });

  // bun-types declares `.rejects.toBe` as void, so awaiting it trips
  // type-aware lint; capture the rejection explicitly instead.
  const rejectionFrom = async (): Promise<unknown> =>
    await processDecision({
      input: decision,
      observationOrder: 1n,
      sourceId: SOURCE_ID,
      scopedDb,
      observedAt: new Date("2026-07-31T12:00:00.000Z"),
    })
      .then((outcome) => (outcome.isErr() ? outcome.error : null))
      .catch((error: unknown) => error);

  test("never starts an upload when the row write fails", async () => {
    rowWrite = "fault";

    const rejection = await rejectionFrom();

    // The pipeline's halt logic branches on the error's own type, so the
    // rethrow must surface the driver error, not a Result wrapper.
    expect(rejection).toBeInstanceOf(DatabaseError);
    expect(putPacksMock).not.toHaveBeenCalled();
    expect(insertedRows).toHaveLength(0);
  });

  test("does not start an upload when the row write times out", async () => {
    rowWrite = "timeout";

    const rejection = await rejectionFrom();

    expect(rejection).toBeInstanceOf(TimeoutError);
    expect(putPacksMock).not.toHaveBeenCalled();
  });
});

describe("processDecision — a refresh whose raw-source write failed", () => {
  let fake: FakeS3;

  beforeEach(() => {
    fake = startFakeS3();
  });

  afterEach(() => {
    fake.stop();
  });

  test("preserves the stored parse until its new raw input is durable", async () => {
    // A failed raw write cannot pair new derived output with the old input.
    // The retry holds the cursor while the existing row and corpus stand.
    fake.failNext({ method: "PUT", code: "AccessDenied", status: 403 });
    existingDecision = {
      id: createSafeId<"caseLawDecision">(),
      sourceId: SOURCE_ID,
      caseNumber: decision.caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      metadata: {},
      sourceHash: "older-hash",
      sourceObservedAt: new Date("2026-07-31T11:00:00.000Z"),
      sourceObservationHash: "older-hash",
      sourceObservationOrder: 0n,
      corpusMirrorStatus: "settled",
      contentHash: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
      hasStoredDocument: false,
      redactedAt: null,
      textWithdrawnToken: null,
      textWithdrawnAt: null,
      sourceRawS3Key: "case-law/raw/older",
      sourceRawContentType: "text/html",
    };

    const outcome = (
      await processDecision({
        input: plainTextIngestionResult({
          ...decision,
          sourceRaw: "<html></html>",
        }),
        observationOrder: 1n,
        sourceId: SOURCE_ID,
        scopedDb,
        observedAt: new Date("2026-07-31T12:00:00.000Z"),
      })
    ).unwrap();

    expect(outcome).toEqual({
      status: "retryable",
      inserted: false,
      reason: "source-raw-write",
      // A refused PUT throws from the store, so it is named as thrown.
      rawWriteFailure: "thrown",
    });
    expect(transferredPacks).toEqual([]);
    expect(insertedRows).toEqual([]);
    expect(updatedDecisionRows).toEqual([]);
    expect(events).not.toContain("intent-reserve");
  });
});

test("the HUDOC crawl reports the publisher hold with its persisted deadline", async () => {
  const heldUntilMs = Date.parse("2100-01-01T00:00:00Z");
  const source = caseLawSourceRow({
    id: SOURCE_ID,
    adapterKey: ADAPTER_KEYS.COE_ECHR,
  });
  const fetchPage = spyOn(coeEchrAdapter, "fetchPage").mockImplementation(
    async () =>
      Result.err(
        new AdapterFetchError({
          message: "Unexpected fixture fetch",
          adapterKey: source.adapterKey,
          cursor: null,
        }),
      ),
  );
  try {
    const outcome = await runIngestionPipeline({
      publisherGate: getPublisherRequestGate(),
      checkPublisherProceedings: undefined,
      source,
      sourceLease: testSourceLease(source, heldUntilMs),
      scopedDb,
    });
    expect(outcome).toMatchObject({
      outcome: "held",
      heldUntilMs,
      nextCursor: source.syncCursor,
      pagesProcessed: 0,
    });
    expect(fetchPage).not.toHaveBeenCalled();
  } finally {
    fetchPage.mockRestore();
  }
});

describe("runIngestionPipeline — canonical corpus write failure", () => {
  test("holds the cursor so the next cycle retries the decision", async () => {
    failTheTransfer();

    const source = caseLawSourceRow({
      id: SOURCE_ID,
      name: "Canonical source",
    });

    czNsAdapter.fetchPage = async () =>
      await Promise.resolve(
        Result.ok({
          decisions: [decision],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: "cursor-2",
        }),
      );

    const result = await runIngestionPipeline({
      publisherGate: getPublisherRequestGate(),
      checkPublisherProceedings: undefined,
      source,
      sourceLease: testSourceLease(source),
      scopedDb,
    });

    expect(result.inserted).toBe(1);
    expect(result.s3UploadFailures).toBe(1);
    expect(result.pagesProcessed).toBe(0);
    expect(result.nextCursor).toBe("cursor-1");
    expect(result.haltReason).toContain("corpus write failure(s)");
    expect(persistedCursor).toBe("cursor-1");
    expect(insertedRows).toHaveLength(1);
  });

  test("holds the cursor when bounded contention does not converge", async () => {
    const decisionId = createSafeId<"caseLawDecision">();
    const recorded = recordedCorpusWrite(decisionId);
    existingDecision = {
      id: decisionId,
      sourceId: SOURCE_ID,
      caseNumber: decision.caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      metadata: {},
      sourceHash: decision.rawHash,
      sourceObservedAt: new Date("2026-07-31T12:00:00.000Z"),
      sourceObservationHash: decision.rawHash,
      sourceObservationOrder: 0n,
      corpusMirrorStatus: "settled",
      contentHash: recorded.contentHash,
      textS3Key: recorded.textKey,
      normalizedS3Key: recorded.sectionsKey,
      astS3Key: recorded.astKey,
      hasStoredDocument: true,
      redactedAt: null,
      textWithdrawnToken: null,
      textWithdrawnAt: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
    };
    mirrorSettlementApplied = false;

    const source = caseLawSourceRow({
      id: SOURCE_ID,
      name: "Canonical source",
    });

    czNsAdapter.fetchPage = async () =>
      await Promise.resolve(
        Result.ok({
          decisions: [decision],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: "cursor-2",
        }),
      );

    const result = await runIngestionPipeline({
      publisherGate: getPublisherRequestGate(),
      checkPublisherProceedings: undefined,
      source,
      sourceLease: testSourceLease(source),
      scopedDb,
    });

    expect(result).toMatchObject({
      inserted: 0,
      skipped: 1,
      s3UploadFailures: 0,
      pagesProcessed: 0,
      nextCursor: "cursor-1",
    });
    expect(result.haltReason).toContain("Concurrent decision reconciliation");
    expect(persistedCursor).toBe("cursor-1");
  });
});

describe("sanitizeResult — decision-date floor", () => {
  test("bounds a stated date by the decision's own jurisdiction", () => {
    const dated = (country: IngestionResult["country"], decisionDate: string) =>
      sanitizeResult({
        ...decision,
        country,
        decisionDate,
        sourceDocumentId: "document-1",
      }).unwrap().decisionDate;
    expect(dated("USA", "1791-08-03")).toBe("1791-08-03");
    expect(dated("USA", "1599-12-31")).toBeUndefined();
    expect(dated("SVK", "1791-08-03")).toBeUndefined();
    expect(dated("SVK", "1800-01-01")).toBe("1800-01-01");
  });
});
