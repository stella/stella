import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { docketFamilyKeyOf } from "@stll/api-contract/decision-docket-reference";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { stellaPublicLawReader } from "@/api/db/rls";
import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { listCaseFileDocuments } from "@/api/handlers/case-law/decisions/case-file";
import {
  lookupDecisionsByIdentities,
  lookupDecisionsByIdentity,
} from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { decisionIdsByIdentitiesQuery } from "@/api/handlers/case-law/decisions/search";
import { normalizeDecisionIdentifierValueIn } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";
import { explainRoot, planNodes } from "@/api/tests/query-plans/plan-walker";

const sourceId = createSafeId<"caseLawSource">();
const shared = [10, 500, 5000].map((holders) => ({
  holders,
  value: `22-${7000 + holders}`,
  id: createSafeId<"caseLawDecision">(),
}));
const exact = "No. 74-8653";
const target = createSafeId<"caseLawDecision">();
const ecli = "ECLI:US:SCOTUS:1975:74.8653";
const citation = "412 U.S. 815";
const subject = {
  id: target,
  sourceId,
  country: "USA",
  caseNumber: "74-8653",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  courtId: "scotus",
  court: "US court",
  language: "en",
  languageGroupKey: "appeal-74-8653",
} as const;
const locator = (value: string) =>
  ({
    kind: "docket",
    value,
    family: value,
    selector: { kind: "none" },
  }) as const;

const queries: { text: string; params: unknown[] }[] = [];
let client: PGlite;
let read: CaseLawPublicReadDb;

// timeout: schema setup and indexed fixture load in embedded Postgres.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({
    client,
    logger: {
      logQuery(text, params) {
        if (/^select /iu.test(text)) {
          queries.push({ text, params });
        }
      },
    },
  });
  read = asTestRaw<CaseLawPublicReadDb>(
    async <T>(fn: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(db, async (tx) => await fn(asTestRaw(tx))),
  );
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "identity-scope" }));
  const keys = sql.join(
    shared.map(({ holders, value }) => sql`(${holders}::int, ${value}::text)`),
    sql`,`,
  );
  await db.execute(sql`
    WITH base AS (
      SELECT value, i FROM (VALUES ${keys}) d(n,value), generate_series(1,n) g(i)
      UNION ALL SELECT 'archive-' || i, i FROM generate_series(1,2490) g(i)
    ), inserted AS (
      INSERT INTO ${caseLawDecisions}
        (id,source_id,case_number,citation_key,court,country,language,created_at,updated_at)
      SELECT gen_random_uuid(), ${sourceId}, value, value, 'Archive court',
        (ARRAY['CZE','SVK','HUN','POL'])[1+i%4], 'en', now(), now() FROM base
      RETURNING id, case_number
    )
    INSERT INTO ${caseLawDecisionIdentifiers} (decision_id,type,value,normalized_value)
    SELECT id,'case-number',case_number,case_number FROM inserted
  `);
  await db.execute(
    sql`ANALYZE ${caseLawDecisions}, ${caseLawDecisionIdentifiers}`,
  );
  await db.insert(caseLawDecisions).values(
    shared.map(({ value, id }) => ({
      id,
      sourceId,
      country: "USA",
      courtId: "scotus",
      court: "US court",
      language: "en",
      caseNumber: value,
      citationKey: value,
    })),
  );
  await db
    .insert(caseLawDecisions)
    .values({ ...subject, citationKey: subject.caseNumber, ecli });
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: target,
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: citation,
    normalizedValue: normalizeDecisionIdentifierValueIn(
      "USA",
      DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      citation,
    ),
  });
}, 120_000);

afterAll(async () => {
  await client.close();
});

// Replay the first SELECT (the membership read, before hydration) under
// the same grants, including for handlers that do not expose a query builder.
const measure = async (
  lookup: (db: CaseLawPublicReadDb) => Promise<readonly { id: string }[]>,
) => {
  queries.length = 0;
  const result = await lookup(read);
  const { text, params } = queries.at(0) ?? panic("Missing identity query");
  const root = await client.transaction(async (tx) => {
    await tx.query(`SET LOCAL ROLE ${stellaPublicLawReader.name}`);
    return explainRoot(
      await tx.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params),
    );
  });
  const rows = planNodes(root).reduce(
    (total, node) =>
      total +
      Number(node["Actual Loops"]) *
        (Number(node["Actual Rows"]) +
          Number(node["Rows Removed by Filter"] ?? 0) +
          Number(node["Rows Removed by Index Recheck"] ?? 0) +
          Number(node["Rows Removed by Join Filter"] ?? 0)),
    0,
  );
  const pages =
    Number(root["Shared Hit Blocks"]) +
    Number(root["Shared Read Blocks"]) +
    Number(root["Local Hit Blocks"]) +
    Number(root["Local Read Blocks"]);
  return { rows, pages, ids: result.map(({ id }) => id) };
};

const docket = async (value: string, country?: string) =>
  await measure(
    async (db) =>
      await db(
        async (tx) =>
          await decisionIdsByIdentitiesQuery({
            tx,
            country,
            reads: [
              {
                identity: {
                  type: "identifier",
                  ...locator(value),
                  jurisdiction: "USA",
                },
                familyKey:
                  country === undefined
                    ? null
                    : docketFamilyKeyOf(value, country),
              },
            ],
          }),
      ),
  );

test("unrelated US decisions do not increase identity work before statistics refresh", async () => {
  const db = drizzle({ client });
  const sample = async (start: number, end: number) => {
    await db.execute(sql`
      WITH inserted AS (
        INSERT INTO ${caseLawDecisions}
          (id,source_id,case_number,citation_key,court_id,court,country,language,fulltext,created_at,updated_at)
        SELECT gen_random_uuid(),${sourceId},'24-cv-'||i,'24-cv-'||i,'scotus','US court','USA','en',
          repeat('The court dismissed the appeal. ', 32),now(),now() FROM generate_series(${start}::int,${end}::int) g(i)
        RETURNING id, case_number
      )
      INSERT INTO ${caseLawDecisionIdentifiers} (decision_id,type,value,normalized_value)
      SELECT id,'case-number',case_number,case_number FROM inserted
    `);
    const ecliLocator = { kind: "ecli", value: ecli } as const;
    return {
      scoped: await docket(exact, "USA"),
      unscoped: await docket(exact),
      ecli: await measure(
        async (caseLawDb) =>
          await lookupDecisionsByIdentity({
            caseLawDb,
            country: "USA",
            locator: ecliLocator,
            readingLanguages: ["en"],
          }),
      ),
      citation: await measure(
        async (caseLawDb) =>
          await lookupDecisionsByIdentity({
            caseLawDb,
            country: "USA",
            locator: { kind: "reporter", value: citation },
            readingLanguages: ["en"],
          }),
      ),
      countries: await measure(
        async (caseLawDb) =>
          await lookupDecisionsByIdentities({
            caseLawDb,
            reads: [
              { country: "USA", locator: ecliLocator },
              { country: "CZE", locator: ecliLocator },
            ],
            readingLanguages: ["en"],
          }),
      ),
      file: await measure(
        async (caseLawDb) =>
          await caseLawDb(async (tx) => {
            const page = await listCaseFileDocuments({ tx, decision: subject });
            return page === false
              ? panic("Invalid case file cursor")
              : page.items;
          }),
      ),
    };
  };
  // Compare adjacent decades. A country scan at the middle size can
  // disappear again when the planner switches back to an id probe.
  const small = await sample(1, 20);
  const medium = await sample(21, 200);
  const large = await sample(201, 2000);
  const details = JSON.stringify({ small, medium, large });

  for (const key of [
    "scoped",
    "unscoped",
    "ecli",
    "citation",
    "countries",
    "file",
  ] as const) {
    expect(medium[key].rows, details).toBeLessThanOrEqual(small[key].rows);
    expect(large[key].rows, details).toBeLessThanOrEqual(medium[key].rows);
    for (const population of [small, medium, large]) {
      const { ids, rows, pages } = population[key];
      expect(ids, details).toEqual([target]);
      // Expanding an unscoped docket probes 160 more keys.
      expect(rows, details).toBeLessThan(key === "unscoped" ? 256 : 64);
      expect(pages, details).toBeGreaterThan(0);
      expect(pages, details).toBeLessThan(64);
    }
  }
});

test.each(shared)(
  "country precedes the limit for $holders other holders across four countries",
  async ({ id, value, holders }) => {
    const { ids, rows, pages } = await docket(value, "USA");
    expect(ids).toEqual([id]);
    expect(rows).toBeLessThan(32 * holders + 128);
    expect(pages).toBeLessThan(24 * holders + 128);
    const resolved = await lookupDecisionsByIdentity({
      caseLawDb: read,
      country: "USA",
      locator: locator(value),
      readingLanguages: ["en"],
    });
    expect(resolved.map((row) => row.id)).toEqual([id]);
  },
);
