import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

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
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { recordCorpusPackRefsTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  formatCorpusLocation,
  packedLocationPackKeySql,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import { PACK_MEMBER_KINDS } from "@/api/lib/legal-search/corpus-pack";
import type {
  EncodedPack,
  PackMemberKind,
} from "@/api/lib/legal-search/corpus-pack";
import { PACK_MEMBER_POINTER } from "@/api/lib/legal-search/corpus-pack-refs";
import { deleteCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
  backfillCaseLawRedactionTombstones,
} from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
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

/** The references the row's live pointers make, by kind. */
const pointerRefsOf = async (decisionId: SafeId<"caseLawDecision">) => {
  const row = (
    await db
      .select(PACK_MEMBER_POINTER)
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId))
  ).at(0);
  if (row === undefined) {
    throw new TypeError("fixture row is missing");
  }
  return [...PACK_MEMBER_KINDS].toSorted().flatMap((kind) => {
    const location = row[kind];
    return location !== null && parseCorpusLocation(location).type === "packed"
      ? [{ kind, location }]
      : [];
  });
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

  test("a withdrawal that empties the document drops its references and keeps the raw one", async () => {
    const id = await storedInPack("refs-withdrawal", 2, PACK_MEMBER_KINDS);

    expect(
      (
        await withdrawCaseLawDecisionDocument({
          decisionId: id,
          removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
          reason: "Fixture document state changed",
          scopedDb,
          deleteCorpus: async (keys, options) =>
            await deleteCorpusDocument(keys, {
              ...options,
              deleteObject: async () => {
                await Promise.resolve();
              },
            }),
        })
      ).unwrap(),
    ).toEqual({ type: "withdrawn" });

    expect(await refsOf(id)).toEqual([
      { kind: "raw", location: packed("raw", 2) },
    ]);
    expect(await pointerRefsOf(id)).toEqual(await refsOf(id));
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

test("the statement's pack key is the parser's for every stored address", async () => {
  const addresses = [
    packed("text", 3),
    formatCorpusLocation({
      type: "packed",
      packKey: "a@1+2#b/pack:c@3+4.stlpack",
      offset: 0,
      length: 0,
      sha256: "f".repeat(64),
    }),
    formatCorpusLocation({
      type: "packed",
      packKey: "key with\ttab and \u0085 next line",
      offset: Number.MAX_SAFE_INTEGER,
      length: Number.MAX_SAFE_INTEGER,
      sha256: "0".repeat(64),
    }),
    `pack:${PACK_KEY}@000${Number.MAX_SAFE_INTEGER}+0#${"a".repeat(64)}`,
    "legal-corpus/objects/text.zst",
    "pack-of-cards/text.zst",
  ];
  const derived = await db.execute<{ pack_key: string | null }>(
    sql`SELECT ${packedLocationPackKeySql(sql`address`)} AS pack_key
          FROM unnest(ARRAY[${sql.join(
            addresses.map((address) => sql`${address}`),
            sql`, `,
          )}]::text[]) WITH ORDINALITY AS a (address, position)
         ORDER BY position`,
  );
  expect(derived.rows.map(({ pack_key }) => pack_key)).toEqual(
    addresses.map((address) => {
      const location = parseCorpusLocation(address);
      return location.type === "packed" ? location.packKey : null;
    }),
  );
  // An address that claims to be packed but breaks the grammar has no pack
  // key in either: the parser refuses it, and the statement's NOT NULL
  // column refuses the NULL.
  const digest = "e".repeat(64);
  const malformed = [
    `pack:${PACK_KEY}@1+2#short`,
    `pack:@1+2#${digest}`,
    `pack:${PACK_KEY}@1+2#${digest}0`,
    `pack:${PACK_KEY}@1+2#${"E".repeat(64)}`,
    `pack:${PACK_KEY}@1-2#${digest}`,
    `pack:${PACK_KEY}@+2#${digest}`,
    `pack:${PACK_KEY}#${digest}`,
    `pack:${PACK_KEY}@1+2#${digest}@3`,
  ];
  for (const address of malformed) {
    expect(() => parseCorpusLocation(address)).toThrow(
      "Malformed packed corpus address",
    );
  }
  // `.` in the key never matches a line terminator.
  const brokenLine = [`\n`, `\r`, ` `, ` `].map(
    (terminator) => `pack:key${terminator}part@1+2#${digest}`,
  );
  for (const address of brokenLine) {
    expect(() => parseCorpusLocation(address)).toThrow(
      "Malformed packed corpus address",
    );
  }
  const unsafe = `${Number.MAX_SAFE_INTEGER + 1}`;
  const unrepresentable = [
    `pack:${PACK_KEY}@${unsafe}+2#${digest}`,
    `pack:${PACK_KEY}@1+${unsafe}#${digest}`,
    `pack:${PACK_KEY}@1+${"9".repeat(400)}#${digest}`,
  ];
  for (const address of unrepresentable) {
    expect(() => parseCorpusLocation(address)).toThrow(
      "Packed corpus address carries an unrepresentable integer",
    );
  }
  const refusedAddresses = [...malformed, ...brokenLine, ...unrepresentable];
  const refused = await db.execute<{ pack_key: string | null }>(
    sql`SELECT ${packedLocationPackKeySql(sql`address`)} AS pack_key
          FROM unnest(ARRAY[${sql.join(
            refusedAddresses.map((address) => sql`${address}`),
            sql`, `,
          )}]::text[]) AS a (address)`,
  );
  expect(refused.rows).toEqual(
    refusedAddresses.map(() => ({ pack_key: null })),
  );
});
