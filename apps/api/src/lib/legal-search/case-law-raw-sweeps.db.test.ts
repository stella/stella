import { S3ServiceException } from "@aws-sdk/client-s3";
import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { CASE_LAW_LIVE_LEGACY_RAW_INDEX } from "@/api/lib/legal-search/case-law-legacy-reference-sql";
import { CASE_LAW_DOCUMENT_ROWS } from "@/api/lib/legal-search/case-law-raw-key-columns";
import {
  RAW_LAYOUT_MODE,
  reconcileCaseLawRawLayoutPage,
} from "@/api/lib/legal-search/case-law-raw-layout";
import {
  documentRowPageQuery,
  isirAttachmentKeyPageQuery,
  otherSourceLegacyReferenceQuery,
  parsedElsewhereQuery,
  savedStatePageQuery,
} from "@/api/lib/legal-search/case-law-raw-references";
import {
  liveLegacyReferenceQuery,
  RAW_PREFIX_STATE,
  sweepCaseLawRawDecision,
} from "@/api/lib/legal-search/case-law-raw-sweeps";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { selectCorpusTombstones } from "@/api/lib/legal-search/corpus-tombstones";
import {
  RAW_SOURCE_FAMILY,
  rawDocumentPrefix,
} from "@/api/lib/legal-search/raw-source-storage";
import { isRecord } from "@/api/lib/type-guards";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const DB_TEST_TIMEOUT_MS = 120_000;
const sourceId = createSafeId<"caseLawSource">();
const currentId = createSafeId<"caseLawDecision">();
const legacyId = createSafeId<"caseLawDecision">();
const redactedId = createSafeId<"caseLawDecision">();
const packedId = createSafeId<"caseLawDecision">();
const legacyKey = `${RAW_SOURCE_FAMILY.CASE_LAW}/raw/${sourceId}/${"a".repeat(64)}`;
const packedAddress = (offset: number) =>
  formatCorpusLocation({
    type: "packed",
    packKey: "case-law/packs/sweep-index.stlpack",
    offset,
    length: 10,
    sha256: "b".repeat(64),
  });
const packedKey = packedAddress(0);

let client: PGlite;
let db: ReturnType<typeof drizzle>;
type ReadTx = Parameters<typeof liveLegacyReferenceQuery>[0];
let readTx: ReadTx;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  // SAFETY: the probe uses the select surface provided by the embedded database.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded database stands in for the root pool
  readTx = db as unknown as ReadTx;
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "raw-sweep-index" }));
  await db.insert(caseLawDecisions).values([
    {
      id: currentId,
      sourceId,
      caseNumber: "current",
      court: "Court",
      country: "CZE",
      language: "cs",
      sourceRawS3Key: `${rawDocumentPrefix({ family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: currentId })}payloads/${"b".repeat(64)}`,
    },
    {
      id: legacyId,
      sourceId,
      caseNumber: "legacy",
      court: "Court",
      country: "CZE",
      language: "cs",
      sourceRawS3Key: legacyKey,
    },
    {
      id: packedId,
      sourceId,
      caseNumber: "15 A 68/2023",
      court: "Krajský soud v Brně",
      country: "CZE",
      language: "cs",
      sourceRawS3Key: packedKey,
    },
    {
      id: redactedId,
      sourceId,
      caseNumber: "redacted",
      court: "Court",
      country: "CZE",
      language: "cs",
      redactedAt: new Date("2026-09-28T00:00:00Z"),
      sourceRawS3Key: legacyKey,
    },
  ]);
}, DB_TEST_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

test(
  "source legacy probe seeks only live legacy pointers",
  async () => {
    expect(
      await liveLegacyReferenceQuery(readTx, { sourceId, limit: 10 }),
    ).toEqual([{ id: legacyId, key: legacyKey, textWithdrawnAt: null }]);

    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: null })
      .where(eq(caseLawDecisions.id, legacyId));
    expect(
      await liveLegacyReferenceQuery(readTx, { sourceId, limit: 10 }),
    ).toEqual([]);

    const query = liveLegacyReferenceQuery(readTx, {
      sourceId,
      limit: 1,
    }).toSQL();
    const plan = await client.transaction(async (tx) => {
      await tx.query("SET LOCAL enable_seqscan = off");
      await tx.query("SET LOCAL enable_bitmapscan = off");
      // The generic plan, which a pooled prepared statement settles on: a
      // bound value proves no partial index predicate there, so the
      // predicate's constants must be spelled inline for the index to apply.
      expect(query.params).toEqual([sourceId, 1]);
      // The simple protocol, which binds nothing, so the parameters stay
      // unknown to the planner.
      const [explained] = await tx.exec(
        `EXPLAIN (COSTS OFF, GENERIC_PLAN) ${query.sql}`,
      );
      if (explained === undefined) {
        return panic("EXPLAIN returned no result");
      }
      return explained.rows.map((row) => {
        const line = isRecord(row) ? row["QUERY PLAN"] : undefined;
        return typeof line === "string"
          ? line
          : panic("EXPLAIN row has no plan text");
      });
    });
    expect(plan.join("\n")).toContain(CASE_LAW_LIVE_LEGACY_RAW_INDEX);
  },
  DB_TEST_TIMEOUT_MS,
);

test("each page of the reference search is one stretch of an index, in its order", async () => {
  const id = currentId;
  const row = {
    sourceId,
    sourceDocumentId: "a",
    payloadKey: null,
    contentType: null,
    bodyKey: null,
  };
  const limit = 5;
  const pages = [
    {
      index: CASE_LAW_LIVE_LEGACY_RAW_INDEX,
      query: otherSourceLegacyReferenceQuery(readTx, {
        sourceId,
        after: { sourceId, id },
        limit,
      }),
    },
    {
      index: "case_law_decisions_parse_pending_idx",
      query: parsedElsewhereQuery(readTx, { after: { id }, limit }),
    },
    ...CASE_LAW_DOCUMENT_ROWS.map((documentRows) => ({
      index: getTableConfig(documentRows.table).name,
      query: documentRowPageQuery(readTx, documentRows, {
        after: row,
        limit,
      }),
    })),
    {
      index: "case_law_isir_attachment_raw_pkey",
      query: isirAttachmentKeyPageQuery(readTx, {
        after: { key: legacyKey },
        limit,
      }),
    },
    {
      index: "case_law_saved_states_pk",
      query: savedStatePageQuery(readTx, {
        after: { decisionId: id, key: "a" },
        limit,
      }),
    },
  ];
  for (const { index, query } of pages) {
    const plan = await client.transaction(async (tx) => {
      await tx.query("SET LOCAL enable_seqscan = off");
      await tx.query("SET LOCAL enable_bitmapscan = off");
      const [explained] = await tx.exec(
        `EXPLAIN (COSTS OFF, GENERIC_PLAN) ${query.toSQL().sql}`,
      );
      return JSON.stringify(
        explained?.rows ?? panic("EXPLAIN returned no result"),
      );
    });
    expect(plan).toContain("Index Cond");
    expect(plan).toContain(index);
    expect(plan).not.toContain("Sort");
  }
});

test(
  "layout delegates packed raw and a sweep denies all erased raw pointers",
  async () => {
    const standaloneSourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    const pointers = {
      raw: packedAddress(10),
      parsed: packedAddress(20),
      observation: packedAddress(30),
    };
    const expected = new Set(Object.values(pointers));
    const parsedInput = {
      parsedSourceHash: "b".repeat(64),
      parsedSourceHashVersion: 1,
      parsedSourceRawS3Key: pointers.parsed,
    };
    const scopedDb = transactionScopedDb(db);
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        id: standaloneSourceId,
        adapterKey: "packed-raw-layout",
      }),
    );
    await db.insert(caseLawDecisions).values({
      id: decisionId,
      sourceId: standaloneSourceId,
      caseNumber: "16 Ad 3/2024",
      court: "Městský soud v Praze",
      country: "CZE",
      language: "cs",
      sourceRawS3Key: pointers.raw,
      ...parsedInput,
    });
    await db.insert(caseLawDecisionSourceIdentities).values({
      decisionId,
      sourceId: standaloneSourceId,
      sourceDocumentId: "16-Ad-3-2024",
      sourceRawS3Key: pointers.observation,
    });
    const fake = startFakeS3();
    try {
      const signal = AbortSignal.timeout(10_000);
      const census = async () =>
        await reconcileCaseLawRawLayoutPage({
          scopedDb,
          sourceId: standaloneSourceId,
          cursor: null,
          limit: 10,
          mode: RAW_LAYOUT_MODE.PLAN,
          readEveryPayload: true,
          signal,
        });
      const sweep = async () =>
        await sweepCaseLawRawDecision({
          scopedDb,
          sourceId: standaloneSourceId,
          decisionId,
          signal,
        });
      const tombstones = async () =>
        await scopedDb(
          async (tx) => await selectCorpusTombstones(tx, [...expected]),
        );
      expect((await census()).counts).toMatchObject({
        packed: 1,
        dangling: 0,
        unmovable: 0,
      });
      expect(await sweep()).toEqual({ type: RAW_PREFIX_STATE.LIVE });
      expect(await tombstones()).toEqual(new Set());
      expect(fake.requests).toHaveLength(0);

      // Replace the live fixture with an erased row that already carries its
      // retained raw and parsed retry targets, without writing onto an erased row.
      await db
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId));
      await db.insert(caseLawDecisions).values({
        id: decisionId,
        sourceId: standaloneSourceId,
        caseNumber: "16 Ad 3/2024",
        court: "Městský soud v Praze",
        country: "CZE",
        language: "cs",
        redactedAt: new Date("2026-09-28T00:00:00Z"),
        sourceRawS3Key: pointers.raw,
        ...parsedInput,
      });
      fake.failNext({ method: "LIST", code: "AccessDenied", status: 403 });
      const rejected = await rejectionOf(sweep());
      expect(rejected).toBeInstanceOf(S3ServiceException);
      expect(rejected).toHaveProperty("name", "AccessDenied");
      expect(await tombstones()).toEqual(expected);
      expect(await sweep()).toEqual({ type: "swept", legacy: "none" });
      expect((await census()).counts.packed).toBe(0);
      expect(new Set(fake.requests.map(({ method }) => method))).toEqual(
        new Set(["LIST"]),
      );
    } finally {
      fake.stop();
    }
  },
  DB_TEST_TIMEOUT_MS, // timeout: the census and two sweeps share a ten-second object-store deadline.
);

/** The CREATE INDEX a migration file holds for one index. */
const migrationCreate = (directory: string, indexName: string): string => {
  const migration = readFileSync(
    nodePath.resolve(
      import.meta.dir,
      "../../../drizzle",
      directory,
      "migration.sql",
    ),
    "utf-8",
  );
  return (
    migration
      .split("--> statement-breakpoint")
      .find((part) => part.includes(`CREATE INDEX CONCURRENTLY "${indexName}"`))
      ?.trim() ?? panic(`Migration has no CREATE INDEX for ${indexName}.`)
  );
};

test(
  // The live legacy raw index is built online and checked against its online
  // declaration in `db/case-law-live-legacy-raw-index.db.test.ts`.
  "migration indexes match the schema-built source indexes",
  async () => {
    for (const { create, indexName } of [
      {
        create: migrationCreate(
          "20260928171100_case_law_source_id_page_idx",
          "case_law_decisions_source_id_page_idx",
        ),
        indexName: "case_law_decisions_source_id_page_idx",
      },
    ]) {
      const copyName = `${indexName}_migration`;
      await client.query(
        create
          .slice(create.indexOf("CREATE INDEX CONCURRENTLY"))
          .trim()
          .replace("CREATE INDEX CONCURRENTLY", "CREATE INDEX")
          .replace(`"${indexName}"`, () => `"${copyName}"`),
      );
      const definitions = await client.query(
        `SELECT pg_get_indexdef('${indexName}'::regclass) AS schema_definition,
                pg_get_indexdef('${copyName}'::regclass) AS migration_definition`,
      );
      const row = definitions.rows.at(0);
      if (!isRecord(row)) {
        panic("Index comparison returned no row.");
      }
      const schemaDefinition = row["schema_definition"];
      const migrationDefinition = row["migration_definition"];
      if (
        typeof schemaDefinition !== "string" ||
        typeof migrationDefinition !== "string"
      ) {
        panic("Index comparison returned no definitions.");
      }
      expect(
        schemaDefinition.replace(indexName, () => "comparison_index"),
      ).toBe(migrationDefinition.replace(copyName, () => "comparison_index"));
    }
  },
  DB_TEST_TIMEOUT_MS,
);
