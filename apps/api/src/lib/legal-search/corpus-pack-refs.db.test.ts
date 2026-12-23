import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCorpusPackRefs,
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawSources,
  relations,
  schedulerJobs,
} from "@/api/db/schema";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  PACK_MEMBER_POINTER,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import { PACK_MEMBER_KINDS } from "@/api/lib/legal-search/corpus-pack";
import type {
  EncodedPack,
  PackMemberKind,
} from "@/api/lib/legal-search/corpus-pack";
import { fetchDecisionDocument } from "@/api/lib/legal-search/sk-document-backfill";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
  backfillCaseLawRedactionTombstones,
} from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { readOfResponse } from "@/api/tests/helpers/publisher-read";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
import { memorySkDocumentRawStorage } from "@/api/tests/helpers/sk-document-raw-storage";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * A pack is kept alive by the references its rows' pointers make. Every
 * writer that moves a pointer off a pack takes that pointer's reference
 * with it in the same transaction, so cleanup never finds a pack pinned by
 * a row that no longer reads it.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
const sourceId = createSafeId<"caseLawSource">();
/** Every pack the canonical writes of this file handed to the transfer. */
const transferred: EncodedPack[] = [];

// A write that replaces a document reads the one it replaces.
const readBytes = {
  readRange: async ({
    key,
    offset,
    length,
  }: {
    key: string;
    offset: number;
    length: number;
  }) => {
    const pack = transferred.find(({ packKey }) => packKey === key);
    if (pack === undefined) {
      throw new Error(`Pack not found: ${key}`);
    }
    return await Promise.resolve(pack.bytes.slice(offset, offset + length));
  },
};

const canonical = {
  mode: "canonical",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: async ({ packs }) => {
      transferred.push(...packs);
      return await Promise.resolve(Result.ok(undefined));
    },
  },
  readBytes,
} satisfies CaseLawCorpusDependencies;

const postgresOnly = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("a postgres-only write must not transfer packs");
    },
  },
  readBytes,
} satisfies CaseLawCorpusDependencies;

const input = (documentId: string, fulltext: string) =>
  plainTextIngestionResult({
    sourceDocumentId: documentId,
    caseNumber: `9 As ${documentId}/2026`,
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    fulltext,
    rawHash: fulltext,
    documentAst: {
      version: 1,
      source: { system: "test", documentId, webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [],
    },
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  });

const observe = async (
  documentId: string,
  fulltext: string,
  observationOrder: bigint,
  corpus: CaseLawCorpusDependencies = postgresOnly,
) => {
  (
    await processDecision({
      input: input(documentId, fulltext),
      sourceId,
      scopedDb,
      observedAt: new Date(`2026-03-0${String(observationOrder)}T00:00:00Z`),
      observationOrder,
      refresh: DECISION_REFRESH.ALWAYS,
      corpus,
    })
  ).unwrap();
};

const PACK_KEY = "legal-corpus/packs/jurisdiction=CZE/fixture@v1+2.stlpack";

const packed = (kind: PackMemberKind, index: number) =>
  formatCorpusLocation({
    type: "packed",
    packKey: PACK_KEY,
    offset: index * 400 + PACK_MEMBER_KINDS.indexOf(kind) * 100,
    length: 100,
    sha256: String(index % 10).repeat(64),
  });

const idOf = async (documentId: string) => {
  const id = (
    await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId))
  ).at(0)?.id;
  if (id === undefined) {
    throw new TypeError(`fixture row ${documentId} is missing`);
  }
  return id;
};

const refsOf = async (decisionId: SafeId<"caseLawDecision">) =>
  await db
    .select({
      kind: caseLawCorpusPackRefs.kind,
      location: caseLawCorpusPackRefs.location,
    })
    .from(caseLawCorpusPackRefs)
    .where(eq(caseLawCorpusPackRefs.decisionId, decisionId))
    .orderBy(asc(caseLawCorpusPackRefs.kind));

/**
 * A stored decision whose members of these kinds sit in one pack, with the
 * references a settlement records for them.
 */
const storedInPack = async (
  documentId: string,
  index: number,
  kinds: readonly PackMemberKind[],
) => {
  await observe(documentId, `Znění rozhodnutí ${documentId}.`, 1n);
  const id = await idOf(documentId);
  await scopedDb(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({
        textS3Key: kinds.includes("text") ? packed("text", index) : null,
        normalizedS3Key: kinds.includes("sections")
          ? packed("sections", index)
          : null,
        astS3Key: kinds.includes("ast") ? packed("ast", index) : null,
        sourceRawS3Key: kinds.includes("raw") ? packed("raw", index) : null,
      })
      .where(eq(caseLawDecisions.id, id));
    await recordCorpusPackRefsTx(tx, [id]);
  });
  expect((await refsOf(id)).map(({ kind }) => kind)).toEqual(
    [...kinds].toSorted(),
  );
  return id;
};

const pointersOf = async (decisionId: SafeId<"caseLawDecision">) => {
  const row = (
    await db
      .select(PACK_MEMBER_POINTER)
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId))
  ).at(0);
  if (row === undefined) {
    throw new TypeError("fixture row is missing");
  }
  return row;
};

/** The references the row's live pointers make, by kind. */
const pointerRefsOf = async (decisionId: SafeId<"caseLawDecision">) => {
  const row = await pointersOf(decisionId);
  return [...PACK_MEMBER_KINDS].toSorted().flatMap((kind) => {
    const location = row[kind];
    return location !== null && parseCorpusLocation(location).type === "packed"
      ? [{ kind, location }]
      : [];
  });
};

// Older writers packed even an empty payload, identified by its content hash.
const emptyPackedDecision = async (documentId: string, index: number) => {
  const id = await storedInPack(documentId, index, PACK_MEMBER_KINDS);
  await db
    .update(caseLawDecisions)
    .set({
      fulltext: null,
      sections: null,
      documentAst: null,
      contentHash: corpusContentHash({ text: null, sections: null, ast: null }),
      documentUrl: "https://obcan.justice.sk/content/public/item/document.pdf",
    })
    .where(eq(caseLawDecisions.id, id));
  expect(await refsOf(id)).toEqual(await pointerRefsOf(id));
  return id;
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = transactionScopedDb(db);
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "corpus-pack-refs-test",
    name: "Corpus pack references test",
  });
});

afterAll(async () => {
  await client.close();
});

describe("pack references follow the row's pointers", () => {
  test("a documentless refresh releases the empty payload and preserves other members of the pack", async () => {
    const id = await emptyPackedDecision("refs-empty", 1);
    const sibling = await storedInPack("refs-sibling", 2, ["raw"]);
    const retained = await refsOf(sibling);

    await observe("refs-empty", "", 2n);

    expect(await pointersOf(id)).toEqual({
      text: null,
      sections: null,
      ast: null,
      raw: null,
    });
    expect(await refsOf(id)).toEqual([]);
    expect(await refsOf(sibling)).toEqual(retained);
  });

  test("a deferred raw replacement releases only the packed raw member", async () => {
    const id = await emptyPackedDecision("refs-deferred", 5);
    const retained = (await refsOf(id)).filter(({ kind }) => kind !== "raw");
    const memory = memorySkDocumentRawStorage();
    memory.objects.set(packed("raw", 5), new TextEncoder().encode('{"id":5}'));

    // An unreadable PDF is captured without replacing the document.
    const outcome = await fetchDecisionDocument({
      publisherGate: getPublisherRequestGate(),
      decisionId: id,
      scopedDb,
      signal: new AbortController().signal,
      rawStorage: memory.storage,
      checkRetention: () => undefined,
      fetchDocument: async () =>
        await Promise.resolve(
          readOfResponse(new Response("%PDF-1.7 not a pdf")),
        ),
    });
    expect(outcome.status).toBe("parked");
    const { raw: key } = await pointersOf(id);
    if (key === null) {
      expect.unreachable("Expected a captured raw envelope");
    }
    expect(parseCorpusLocation(key).type).toBe("object");
    expect(memory.objects.has(key)).toBe(true);
    expect(await pointerRefsOf(id)).toEqual(retained);
    expect(await refsOf(id)).toEqual(retained);
  });

  test("a refresh that moves the document off its pack drops those references in its transaction", async () => {
    // Stored canonically: the settlement packs the document and records its
    // references.
    await observe("refs-refresh", "První znění rozhodnutí.", 1n, canonical);
    const id = await idOf("refs-refresh");
    const stored = await pointerRefsOf(id);
    expect(stored.map(({ kind }) => kind)).toContain("text");
    expect(await refsOf(id)).toEqual(stored);

    // Under `off` storage the refresh writes the document into the row and
    // clears the pointers the canonical period left behind; no settlement
    // follows to record anything.
    await observe("refs-refresh", "Pozdější znění rozhodnutí.", 2n);

    expect(await pointerRefsOf(id)).toEqual([]);
    expect(await refsOf(id)).toEqual([]);
  });
});

/** Run the redaction tombstone backfill over a decision with a redact job. */
const redactByBackfill = async (
  id: SafeId<"caseLawDecision">,
  jobId: string,
) => {
  await db.insert(caseLawIndexJobs).values({
    decisionId: id,
    generation: "case_law_v1",
    operation: "redact",
    status: "succeeded",
  });
  await db.insert(schedulerJobs).values({
    description: "pack reference redaction test",
    id: jobId,
    ...heldSchedulerLease("corpus-pack-refs-test-lease"),
    nextRunAt: new Date("2026-08-01T00:00:00.000Z"),
    schedule: { type: "interval", everyMs: 60_000 },
    task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
  });
  const job = (
    await db.select().from(schedulerJobs).where(eq(schedulerJobs.id, jobId))
  ).at(0);
  if (job === undefined) {
    throw new TypeError("expected scheduler job");
  }

  await backfillCaseLawRedactionTombstones(
    asTestRaw<SchedulerTaskContext>({
      db,
      job,
      payload: job.payload,
      dueAt: DueSlot.of(job),
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
      logger,
    }),
  );
  const row = (
    await db
      .select({ redactedAt: caseLawDecisions.redactedAt })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
  ).at(0);
  expect(row?.redactedAt).not.toBeNull();
};

describe("the redaction tombstone backfill leaves a decision it redacts no pack reference", () => {
  test("whose document pointers it clears", async () => {
    const id = await storedInPack("refs-redaction", 3, [
      "text",
      "sections",
      "ast",
    ]);
    await redactByBackfill(id, "test.corpus-pack-refs.redaction-document");
    expect(await refsOf(id)).toEqual([]);
  });

  test("whose only packed member is the raw one, a pointer it leaves", async () => {
    const id = await storedInPack("refs-redaction-raw", 4, ["raw"]);
    await redactByBackfill(id, "test.corpus-pack-refs.redaction-raw");
    expect(await pointerRefsOf(id)).toEqual([
      { kind: "raw", location: packed("raw", 4) },
    ]);
    expect(await refsOf(id)).toEqual([]);
  });
});
