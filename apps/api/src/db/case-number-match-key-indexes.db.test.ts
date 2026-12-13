import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createTestPglite } from "@/api/tests/pglite-test-db";

import citationsBackfillMatchKey from "./online-migration-entries/indexes-case-law-citations-identifier-backfill-match-key-idx";
import citationsReopenableIdentifierMatchKey from "./online-migration-entries/indexes-case-law-citations-reopenable-identifier-match-key-idx";
import citationsReopenableMatchKey from "./online-migration-entries/indexes-case-law-citations-reopenable-match-key-idx";
import citationsReopenableMatchKeyPage from "./online-migration-entries/indexes-case-law-citations-reopenable-match-key-page-idx";
import identifiersMatchKey from "./online-migration-entries/indexes-case-law-decision-identifiers-match-key-idx";
import decisionsMatchKey from "./online-migration-entries/indexes-case-law-decisions-citation-match-key-all-idx";
import decisionsPublishedMatchKey from "./online-migration-entries/indexes-case-law-decisions-citation-match-key-published-idx";

/**
 * The case-number match-key indexes are built in the online phase from their
 * entries' `createSql`, and declared in the schema for every other reader of
 * it. Each entry is proved here to build exactly the index the schema
 * declares, spelled as PostgreSQL renders it (`definitionBody`), so a query
 * built from `caseNumberMatchKeySql` meets the expression it indexes.
 */

const KEY_REOPEN_MIGRATION = "20261213015942_case_law_citation_key_reopens";
const MIGRATIONS = new Set([
  "20261119215600_case_number_match_key_indexes",
  "20261120003000_case_number_match_key_full_index",
  KEY_REOPEN_MIGRATION,
]);

let client: Awaited<ReturnType<typeof createTestPglite>>;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const indexDefinition = async (name: string) =>
  (
    await client.query<{ definition: string | null }>(
      "SELECT pg_get_indexdef(to_regclass($1)) AS definition",
      [name],
    )
  ).rows.at(0)?.definition;

const matchKeyIndexes = [
  identifiersMatchKey,
  decisionsMatchKey,
  decisionsPublishedMatchKey,
  citationsReopenableMatchKey,
  citationsReopenableMatchKeyPage,
  citationsReopenableIdentifierMatchKey,
  citationsBackfillMatchKey,
].flatMap((entry) => entry.values);

test("each online entry builds the match-key index the schema declares", async () => {
  expect(matchKeyIndexes.map(({ name }) => name).toSorted()).toEqual([
    "case_law_citations_identifier_backfill_match_key_idx",
    "case_law_citations_reopenable_identifier_match_key_idx",
    "case_law_citations_reopenable_match_key_idx",
    "case_law_citations_reopenable_match_key_page_idx",
    "case_law_decision_identifiers_match_key_idx",
    "case_law_decisions_citation_match_key_all_idx",
    "case_law_decisions_citation_match_key_published_idx",
  ]);
  for (const {
    name,
    introducedBy,
    createSql,
    definitionBody,
  } of matchKeyIndexes) {
    expect(MIGRATIONS.has(introducedBy)).toBe(true);
    const migration = readFileSync(
      nodePath.resolve(
        import.meta.dir,
        `../../drizzle/${introducedBy}/migration.sql`,
      ),
      "utf-8",
    );
    expect(migration).toContain(name);
    const expected = `CREATE INDEX ${name} ${definitionBody}`;
    // db-await-in-loop: each index is read, dropped and rebuilt in order
    expect(await indexDefinition(name)).toBe(expected);
    // db-await-in-loop: rebuilt as the online phase builds it
    await client.query(`DROP INDEX "${name}"`);
    // db-await-in-loop: rebuilt as the online phase builds it
    await client.query(createSql);
    // db-await-in-loop: read back after the rebuild
    expect(await indexDefinition(name)).toBe(expected);
  }
});

test("the key reopen queue accepts only valid phase and cursor combinations", async () => {
  const holder = "0198e331-e578-7000-8000-0000000004a0";
  const cursor = "0198e331-e578-7000-8000-0000000004a1";
  const day = "2020-05-07";
  const activatedAt = "2026-12-12T12:00:00Z";
  const insert = async (
    key: string,
    fields: {
      phase: string;
      activatedAt?: string;
      holderId?: string;
      country?: string;
      date?: string;
      citation?: string;
    },
  ) =>
    await client.query(
      `INSERT INTO case_law_citation_key_reopens
         (match_key, jurisdiction, phase, activated_at, holder_id, holder_country, holder_date, cursor_citation_id)
       VALUES ($1, 'CZE', $2, $3, $4, $5, $6, $7)
       RETURNING phase`,
      [
        key,
        fields.phase,
        fields.activatedAt ?? null,
        fields.holderId ?? null,
        fields.country ?? null,
        fields.date ?? null,
        fields.citation ?? null,
      ],
    );

  const valid = [
    { phase: "queued" },
    { phase: "contest", activatedAt, holderId: holder, country: "CZE" },
    {
      phase: "contest",
      activatedAt,
      holderId: holder,
      country: "CZE",
      date: day,
      citation: cursor,
    },
    { phase: "revive", activatedAt, citation: cursor },
  ];
  for (const [index, fields] of valid.entries()) {
    // db-await-in-loop: one fixture per legal queue checkpoint.
    expect((await insert(`checkpoint-${index}`, fields)).rows).toEqual([
      { phase: fields.phase },
    ]);
  }
  const invalid = [
    { phase: "unknown" },
    { phase: "queued", activatedAt },
    { phase: "queued", holderId: holder },
    { phase: "queued", country: "CZE" },
    { phase: "queued", date: day },
    { phase: "queued", citation: cursor },
    { phase: "contest", holderId: holder, country: "CZE" },
    { phase: "contest", activatedAt, holderId: holder },
    { phase: "contest", activatedAt, country: "CZE" },
    { phase: "revive", citation: cursor },
    { phase: "revive", activatedAt },
    { phase: "revive", activatedAt, holderId: holder, citation: cursor },
    { phase: "revive", activatedAt, country: "CZE", citation: cursor },
    { phase: "revive", activatedAt, date: day, citation: cursor },
  ];
  for (const [index, fields] of invalid.entries()) {
    // db-await-in-loop: identify the rejected checkpoint shape.
    expect(await rejectionOf(insert(`invalid-${index}`, fields))).toMatchObject(
      {
        code: "23514",
        constraint: "case_law_citation_key_reopens_phase",
      },
    );
  }
});

test("the key reopen queue rejects negative attempts", async () => {
  expect(
    await rejectionOf(
      client.query(`
      INSERT INTO case_law_citation_key_reopens (match_key, jurisdiction, attempts)
      VALUES ('negative-attempts', 'CZE', -1)
    `),
    ),
  ).toMatchObject({
    code: "23514",
    constraint: "case_law_citation_key_reopens_attempts_nonnegative",
  });
});

test("the key reopen queue rejects an unknown failure reason", async () => {
  expect(
    await rejectionOf(
      client.query(`
      INSERT INTO case_law_citation_key_reopens (match_key, jurisdiction, last_failure)
      VALUES ('unknown-failure', 'CZE', 'unclassified')
    `),
    ),
  ).toMatchObject({
    code: "23514",
    constraint: "case_law_citation_key_reopens_failure_values",
  });
});

test("the key reopen migration installs the checks declared by the schema", async () => {
  const checksSql = `
    SELECT conname, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint
    WHERE conrelid = 'case_law_citation_key_reopens'::regclass AND contype = 'c'
    ORDER BY conname
  `;
  const declared = (await client.query(checksSql)).rows;
  expect(declared).toHaveLength(3);
  const migration = readFileSync(
    nodePath.resolve(
      import.meta.dir,
      `../../drizzle/${KEY_REOPEN_MIGRATION}/migration.sql`,
    ),
    "utf-8",
  );
  await client.transaction(async (tx) => {
    await tx.exec("DROP TABLE case_law_citation_key_reopens");
    await tx.exec(migration);
    expect((await tx.query(checksSql)).rows).toEqual(declared);
  });
});
