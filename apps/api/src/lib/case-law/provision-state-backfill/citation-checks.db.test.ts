import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawDecisions,
  caseLawProvisionCitations,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { createProvisionCitationCheckStep } from "./citation-checks";
import type { ProvisionBackfillSession } from "./step";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let connection: ProvisionBackfillSession;
const source = caseLawSourceRow();

const VIOLATED = "provision_citations_work_number_shape";
const PENDING = [
  "provision_citations_unit_values",
  "provision_citations_selection_values",
] as const;

// timeout: builds a database from the schema.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  connection = {
    setTransactionBudget: async () => undefined,
    execute: async (query, params = []) => {
      await client.query(query, [...params]);
    },
    query: async (query, params = []) =>
      (await client.query(query, [...params])).rows,
  };
  await db.insert(caseLawSources).values(source);
}, 120_000);
afterAll(async () => await client.close());

const definitionOf = async (name: string): Promise<string> =>
  (
    await client.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = 'public.case_law_provision_citations'::regclass
          AND conname = $1`,
      [name],
    )
  ).rows.at(0)?.definition ?? "";

/** Puts a check back to NOT VALID, as its migration leaves it. */
const unvalidate = async (name: string) => {
  const definition = await definitionOf(name);
  expect(definition).toContain("CHECK");
  await client.query(
    `ALTER TABLE case_law_provision_citations DROP CONSTRAINT "${name}"`,
  );
  return async () => {
    await client.query(
      `ALTER TABLE case_law_provision_citations ADD CONSTRAINT "${name}" ${definition} NOT VALID`,
    );
  };
};

const validated = async (): Promise<Map<string, boolean>> =>
  new Map(
    (
      await client.query<{ name: string; validated: boolean }>(
        `SELECT conname AS name, convalidated AS validated FROM pg_constraint
          WHERE conrelid = 'public.case_law_provision_citations'::regclass
            AND contype = 'c'`,
      )
    ).rows.map(({ name, validated: isValid }) => [name, isValid]),
  );

// timeout: builds a database from the schema and validates its checks.
test("a check an older row violates is set aside, and the checks after it still validate", async () => {
  const readdViolated = await unvalidate(VIOLATED);
  const readdPending = await Promise.all(PENDING.map(unvalidate));
  // A row stored before the work number shape was required: a national
  // citation with no work number.
  const decisionId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId: source.id,
    country: "CZE",
    language: "cs",
    court: "Court",
    caseNumber: decisionId,
    decisionDate: "2020-03-01",
    metadata: {},
  });
  await db.insert(caseLawProvisionCitations).values({
    id: createSafeId<"caseLawProvisionCitation">(),
    decisionId,
    jurisdiction: "CZE",
    workIdentifier: "89/2012 Sb.",
    workNumber: 0,
    workYear: 0,
    workCollection: "Sb.",
    unit: "section",
    section: 1,
    workEli: "/eli/cz/sb/2012/89",
    anchor: "s1",
    spanStart: 0,
    spanEnd: 5,
    sentenceText: "Citation",
    confidence: 1,
  });
  await readdViolated();
  for (const readd of readdPending) {
    await readd();
  }

  const reported: unknown[] = [];
  const setAside = new Set<string>();
  const step = createProvisionCitationCheckStep({
    setAside,
    report: (event) => {
      reported.push(event);
    },
  });
  let scans = 0;
  const counting: ProvisionBackfillSession = {
    ...connection,
    execute: async (query, params) => {
      if (query.includes("VALIDATE CONSTRAINT")) {
        scans += 1;
      }
      await connection.execute(query, params);
    },
  };
  // As successive scheduler runs would: one unit each, until nothing is left
  // that this process can validate.
  for (let run = 0; run < 10; run += 1) {
    (await step.advance(counting)).unwrap();
  }

  const states = await validated();
  expect(states.get(VIOLATED)).toBe(false);
  for (const name of PENDING) {
    expect(states.get(name)).toBe(true);
  }
  // Declared first, the violated check was tried first and only once; the
  // ones after it each took one scan.
  expect(scans).toBe(1 + PENDING.length);
  expect([...setAside]).toEqual([VIOLATED]);
  expect(reported).toEqual([
    { constraintName: VIOLATED, tableName: "case_law_provision_citations" },
  ]);
  expect(await step.readCompletion(counting)).toEqual({
    type: "incomplete",
    reason: `rows violate ${VIOLATED}, set aside until a restart`,
  });

  // A new process tries the check once more.
  const restarted = createProvisionCitationCheckStep({ report: () => {} });
  expect(await restarted.readCompletion(counting)).toEqual({
    type: "incomplete",
    reason: `constraint ${VIOLATED} is not validated`,
  });
  (await restarted.advance(counting)).unwrap();
  expect(scans).toBe(2 + PENDING.length);
}, 180_000);
