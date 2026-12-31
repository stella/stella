import { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { DocumentAst } from "@stll/legal-ast/document-ast";

import {
  caseLawDecisionAliases,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  readDecisionTextPage,
  readPassageSourcePointers,
} from "./citation-passages";

const changes = {
  revision: sql`UPDATE case_law_published_decisions SET sections = '[]'::jsonb`,
  country: sql`UPDATE case_law_published_decisions SET country = 'SVK'`,
  publication: sql`DELETE FROM case_law_published_decisions`,
  redistribution: sql`UPDATE case_law_sources SET descriptor = '{"allowsRedistribution":false,"allowsDerivedAi":true}'::jsonb`,
  derivedAi: sql`UPDATE case_law_sources SET descriptor = '{"allowsRedistribution":true,"allowsDerivedAi":false}'::jsonb`,
  revisionPolicy: sql`WITH updated AS (UPDATE case_law_published_decisions SET updated_at = '2026-01-01T00:00:00.123457Z' RETURNING id) UPDATE case_law_sources SET descriptor = '{"allowsRedistribution":true,"allowsDerivedAi":false}'::jsonb`,
  tombstone: sql`SELECT 1`,
};
type FixtureDb = { execute: (query: SQL) => Promise<unknown> };

const createFixture = async (db: FixtureDb) => {
  const columns = [
    publishedCaseLawDecisions.id,
    publishedCaseLawDecisions.sourceId,
    publishedCaseLawDecisions.country,
    publishedCaseLawDecisions.language,
    publishedCaseLawDecisions.documentUrl,
    publishedCaseLawDecisions.updatedAt,
    publishedCaseLawDecisions.contentHash,
    publishedCaseLawDecisions.astS3Key,
    publishedCaseLawDecisions.documentAst,
    publishedCaseLawDecisions.sections,
    publishedCaseLawDecisions.extractionWarnings,
    publishedCaseLawDecisions.redactedAt,
    publishedCaseLawDecisions.textWithdrawnAt,
  ];
  await db.execute(
    sql`CREATE TABLE case_law_published_decisions (${sql.join(
      columns.map(
        (column) =>
          sql`${sql.identifier(column.name)} ${sql.raw(column.getSQLType())}`,
      ),
      sql`, `,
    )})`,
  );
  await db.execute(
    sql`CREATE TABLE ${caseLawDecisionAliases} (${sql.identifier(caseLawDecisionAliases.retiredDecisionId.name)} ${sql.raw(caseLawDecisionAliases.retiredDecisionId.getSQLType())} PRIMARY KEY)`,
  );
  await db.execute(
    sql`CREATE TABLE case_law_sources (id uuid, descriptor jsonb)`,
  );
  const sourceId = createSafeId<"caseLawSource">();
  await db.execute(
    sql`INSERT INTO case_law_sources VALUES (${sourceId}, NULL)`,
  );
  return { ...(await insertDecision(db, sourceId)), sourceId };
};

const insertDecision = async (
  db: FixtureDb,
  sourceId: SafeId<"caseLawSource">,
) => {
  const id = createSafeId<"caseLawDecision">();
  const ast = {
    version: 1,
    source: { system: "test", documentId: id, webUrl: "", printUrl: "" },
    metadata: {
      caseNumber: "Synthetic 1",
      court: "Synthetic court",
      ecli: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      {
        id: "p1",
        anchorId: "p1",
        type: "paragraph",
        inlines: [{ type: "text", text: "Synthetic citation text." }],
        plainText: "Synthetic citation text.",
      },
    ],
  } satisfies DocumentAst;
  await db.execute(sql`INSERT INTO case_law_published_decisions (id, source_id, country, language, updated_at, content_hash, ast_s3_key, document_ast, sections, extraction_warnings)
      VALUES (${id}, ${sourceId}, 'CZE', 'cs', '2026-01-01T00:00:00.123456Z', 'hash', ${`synthetic/${id}`}, ${JSON.stringify(ast)}::text::jsonb, '[{"index":0,"text":"Synthetic citation text.","type":"argumentation","title":null}]'::jsonb, '[]'::jsonb)`);
  return { id, ast };
};

for (const [fence, change] of Object.entries(changes)) {
  for (const mode of ["cached", "windowed"] as const) {
    test(`${fence} fence prevents citation text from a ${mode} read`, async () => {
      const client = await PGlite.create();
      const db = drizzle({ client });
      try {
        const { id, ast } = await createFixture(db);
        const tx = asTestRaw<CaseLawPublicReadTransaction>(db);
        let admissionReads = 0;
        const mutateAt = mode === "cached" ? 1 : 4;
        let phase: "warm" | "probe" = "warm";
        const caseLawDb = Object.assign(
          async <T>(
            fn: (value: CaseLawPublicReadTransaction) => Promise<T>,
          ) => {
            admissionReads += 1;
            if (
              phase === "probe" &&
              admissionReads === mutateAt &&
              fence !== "tombstone"
            ) {
              await db.execute(change);
            }
            return await fn(tx);
          },
          caseLawPublicReadDb,
        );
        const pointers = await readPassageSourcePointers(
          tx,
          [id],
          ["CZE", "SVK"],
        );
        expect(pointers).toHaveLength(1);
        if (mode === "cached") {
          const warm = await readDecisionTextPage({
            caseLawDb,
            pointers,
            countries: ["CZE", "SVK"],
            evidenceDecisionIds: new Set([id]),
            readTombstones: async () => new Set(),
          });
          const warmed = warm.get(id);
          if (warmed?.type !== "source" || warmed.text === null) {
            panic("The warm read found no citation text");
          }
          expect(warmed.text.ast.allBlocks()).toEqual(ast.blocks);
        }
        admissionReads = 0;
        phase = "probe";
        let reads = 0;
        const result = await readDecisionTextPage({
          caseLawDb,
          pointers,
          countries: ["CZE", "SVK"],
          evidenceDecisionIds: new Set([id]),
          readTombstones: async () => {
            reads += 1;

            return fence === "tombstone" && reads >= (mode === "cached" ? 1 : 2)
              ? new Set([`synthetic/${id}`])
              : new Set<string>();
          },
        });
        expect(reads).toBeGreaterThanOrEqual(2);
        if (fence === "derivedAi" || fence === "revisionPolicy") {
          expect(result.get(id)).toMatchObject({
            type: "source",
            text: null,
            textWithheldReason: "source_licence",
          });
        } else {
          expect(result.get(id)).toEqual({ type: "unavailable" });
        }
      } finally {
        await client.close();
      }
    });
  }
}

test("a decision withdrawn while a later group is read is not served", async () => {
  const client = await PGlite.create();
  const db = drizzle({ client });
  try {
    const { id, sourceId } = await createFixture(db);
    const others: SafeId<"caseLawDecision">[] = [];
    for (
      let seeded = 0;
      seeded < LIMITS.caseLawCitationPassageConcurrency;
      seeded += 1
    ) {
      others.push((await insertDecision(db, sourceId)).id);
    }
    const tx = asTestRaw<CaseLawPublicReadTransaction>(db);
    let reads = 0;
    const caseLawDb = Object.assign(
      async <T>(fn: (value: CaseLawPublicReadTransaction) => Promise<T>) => {
        reads += 1;
        // Admission, then the first group's structure and section reads: the
        // fourth read belongs to the second group.
        if (reads === 4) {
          await db.execute(
            sql`DELETE FROM case_law_published_decisions WHERE id = ${id}`,
          );
        }
        return await fn(tx);
      },
      caseLawPublicReadDb,
    );
    const sources = await readPassageSourcePointers(
      tx,
      [id, ...others],
      ["CZE"],
    );
    // The withdrawn decision is in the first group.
    const pointers = sources.toSorted(
      (left, right) => Number(right.id === id) - Number(left.id === id),
    );
    const result = await readDecisionTextPage({
      caseLawDb,
      pointers,
      countries: ["CZE"],
      evidenceDecisionIds: new Set(),
      readTombstones: async () => new Set(),
    });
    // One admission before the page and one after it, whatever its groups.
    expect(reads).toBe(6);
    expect(result.get(id)).toEqual({ type: "unavailable" });
    for (const other of others) {
      expect(result.get(other)).toMatchObject({
        type: "source",
        textWithheldReason: null,
      });
      expect(result.get(other)).not.toMatchObject({ text: null });
    }
  } finally {
    await client.close();
  }
});

test("a page without evidence windows reads section text only when the section index misses", async () => {
  const client = await PGlite.create();
  const db = drizzle({ client });
  try {
    const { id } = await createFixture(db);
    const tx = asTestRaw<CaseLawPublicReadTransaction>(db);
    let reads = 0;
    const caseLawDb = Object.assign(
      async <T>(fn: (value: CaseLawPublicReadTransaction) => Promise<T>) => {
        reads += 1;
        return await fn(tx);
      },
      caseLawPublicReadDb,
    );
    const pointers = await readPassageSourcePointers(tx, [id], ["CZE", "SVK"]);
    const read = async (evidenceDecisionIds: ReadonlySet<string>) => {
      reads = 0;
      const result = await readDecisionTextPage({
        caseLawDb,
        pointers,
        countries: ["CZE", "SVK"],
        evidenceDecisionIds,
        readTombstones: async () => new Set(),
      });
      return { reads, text: result.get(id) };
    };
    // Cold: admission, AST, section index and revalidation.
    expect(await read(new Set())).toMatchObject({
      reads: 4,
      text: { type: "source", text: { evidenceSections: null } },
    });
    // Warm: both caches hit, so only admission and revalidation read.
    expect(await read(new Set())).toMatchObject({
      reads: 2,
      text: { type: "source", text: { evidenceSections: null } },
    });
    // A row with evidence windows reads its section text on a warm read too.
    expect(await read(new Set([id]))).toMatchObject({
      reads: 3,
      text: {
        type: "source",
        text: {
          evidenceSections: [
            expect.objectContaining({ text: "Synthetic citation text." }),
          ],
        },
      },
    });
  } finally {
    await client.close();
  }
});
