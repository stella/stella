import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import * as v from "valibot";

import { LEGISLATION_IDENTITY_MODES } from "@stll/api-contract/legislation-expression";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { lastDayBefore } from "@stll/api-contract/statute-version";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import { legislationSources } from "@/api/db/schema";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { toSafeId } from "@/api/lib/branded-types";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import {
  inForceOn,
  inForceToday,
  legislationStatusToday,
  legislationVersionRefAt,
  versionStandingOn,
  windowAppliesToday,
} from "@/api/lib/legal-search/legislation-validity-window";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * An act kept as one undated text can still state the last day its source
 * vouches for. The stored limit is the day after, and the reading turns at
 * midnight of the act's own legal day, without a re-ingest.
 */

const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000f11",
);
const NAMESPACE = "limits";
const CLOCK = "transaction_timestamp()";
const REF = legislationVersionRefAt("d");
const DIALECT = new PgDialect();

const corpus = {
  mode: "off",
  write: async (input) => {
    const plan = planCorpusDocumentWrite(input);
    return Result.ok(
      plan.type === "put"
        ? { type: "written" as const, written: plan.written }
        : plan,
    );
  },
} satisfies LegislationCorpusDependencies;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let scopedDb: ScopedDb;

beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  await db.insert(legislationSources).values({
    id: SOURCE_ID,
    adapterKey: "claim-cutoff-legal-day-test",
    name: "Claim cutoff test",
    expressionNamespace: NAMESPACE,
    identityMode: LEGISLATION_IDENTITY_MODES.publisher,
  });
});

afterEach(() => {
  setSystemTime();
});

afterAll(async () => {
  await client.close();
});

const dayAfter = (day: string): string =>
  Temporal.PlainDate.from(day).add({ days: 1 }).toString();

/** The limit of an act whose parts end on these days: past the latest. */
const limitOf = (lastDays: readonly [string, ...string[]]): string =>
  dayAfter(lastDays.toSorted().at(-1) ?? lastDays[0]);

/** Runs a statement as if its transaction had begun at `instant`. */
const queryAt = async (statement: SQL, instant: string) => {
  const { sql: text, params } = DIALECT.sqlToQuery(statement);
  // Not vacuous: a reading that stopped using this clock fails here.
  expect(text).toContain(CLOCK);
  const { rows } = await client.query(
    text.replaceAll(CLOCK, () => `TIMESTAMPTZ '${instant}'`),
    params,
  );
  return rows;
};

const readingSchema = v.object({
  served: v.boolean(),
  in_force: v.boolean(),
  status: v.string(),
  fulltext: v.nullable(v.string()),
  claim_cutoff: v.nullable(v.string()),
  version_valid_to: v.nullable(v.string()),
});

const readAt = async (id: string, instant: string) => {
  const rows = await queryAt(
    sql`
      SELECT ${windowAppliesToday(REF)} AS served,
             ${inForceToday(REF)} AS in_force,
             ${legislationStatusToday(REF)} AS status,
             d.fulltext,
             d.claim_cutoff::text AS claim_cutoff,
             d.version_valid_to::text AS version_valid_to
        FROM legislation_documents AS d
       WHERE d.id = ${id}::uuid
    `,
    instant,
  );
  expect(rows).toHaveLength(1);
  return v.parse(readingSchema, rows.at(0));
};

const store = async (
  number: number,
  lastDays: readonly [string, ...string[]],
) => {
  const eli = `at/test/${String(number)}`;
  const result = await processSingleLegislationDocument(
    {
      sourceId: SOURCE_ID,
      eli,
      title: `Act ${String(number)}`,
      country: "AUT",
      language: "de",
      status: "current",
      version: { type: "unversioned" },
      claimCutoff: limitOf(lastDays),
      expression: { publisherId: `${NAMESPACE}:${eli}` },
      fulltext: `§ 1 Act ${String(number)}`,
      rawHash: sha256Hex(eli),
    },
    scopedDb,
    { corpus },
  );
  if (result.type !== "stored") {
    return panic(`expected a stored act, got ${result.type}`);
  }
  return { id: result.id, fulltext: `§ 1 Act ${String(number)}` };
};

describe("an undated act with a stated last day", () => {
  test.each([
    {
      season: "winter",
      number: 1,
      lastDay: "2026-12-31",
      before: "2026-12-31T22:59:59Z",
      after: "2026-12-31T23:00:00Z",
    },
    {
      season: "summer",
      number: 2,
      lastDay: "2027-06-30",
      before: "2027-06-30T21:59:59Z",
      after: "2027-06-30T22:00:00Z",
    },
  ])(
    "is in force through that day and turns at local midnight in $season",
    async ({ number, lastDay, before, after }) => {
      const { id, fulltext } = await store(number, [lastDay]);
      const limit = dayAfter(lastDay);
      const stored = {
        fulltext,
        served: true,
        claim_cutoff: limit,
        version_valid_to: null,
      };
      expect(await readAt(id, before)).toEqual({
        ...stored,
        in_force: true,
        status: "current",
      });
      // The text is still served; only the claim that it is in force ends.
      expect(await readAt(id, after)).toEqual({
        ...stored,
        in_force: false,
        status: "unknown",
      });

      const version = {
        status: "current",
        versionValidFrom: null,
        versionValidTo: null,
        claimCutoff: limit,
      };
      setSystemTime(new Date(before));
      // Readers print this day, the last one the version stands as current on.
      expect(lastDayBefore(limit)).toBe(legalToday("AUT"));
      expect(legalToday("AUT")).toBe(lastDay);
      expect(versionStandingOn(version, legalToday("AUT"))).toBe("current");
      setSystemTime(new Date(after));
      expect(legalToday("AUT")).toBe(limit);
      expect(versionStandingOn(version, legalToday("AUT"))).toBe(
        "status_unknown",
      );
    },
  );

  test("stays in force until the later of two last days", async () => {
    const { id } = await store(3, ["2035-12-31", "2026-12-31"]);
    for (const [instant, inForce] of [
      ["2026-12-31T12:00:00Z", true],
      ["2027-01-01T12:00:00Z", true],
      ["2035-12-31T22:59:59Z", true],
      ["2035-12-31T23:00:00Z", false],
    ] as const) {
      expect(await readAt(id, instant)).toMatchObject({
        in_force: inForce,
        status: inForce ? "current" : "unknown",
      });
    }
  });

  test("is not in force when its last day was over before it was stored", async () => {
    const { id, fulltext } = await store(4, ["2020-01-31"]);
    const { rows } = await client.query(
      "SELECT created_at::text AS instant, status AS stored FROM legislation_documents WHERE id = $1",
      [id],
    );
    const { instant, stored } = v.parse(
      v.object({ instant: v.string(), stored: v.string() }),
      rows.at(0),
    );
    // The row keeps what its source stated; the limit is applied on reading.
    expect(stored).toBe("current");
    expect(await readAt(id, instant)).toMatchObject({
      in_force: false,
      status: "unknown",
      served: true,
      fulltext,
    });
  });
});

const FIRST_DAY = Temporal.PlainDate.from("2026-01-01");
const dayArbitrary = fc
  .integer({ min: 0, max: 4000 })
  .map((days) => FIRST_DAY.add({ days }).toString());

test("an act is in force exactly through its latest last day", async () => {
  await assertProperty(
    "an act is in force exactly through its latest last day",
    fc.property(
      fc.array(
        fc.record({
          lastDays: fc.tuple(dayArbitrary, dayArbitrary, dayArbitrary),
          count: fc.integer({ min: 1, max: 3 }),
          offset: fc.integer({ min: -3, max: 3 }),
        }),
        { minLength: 1, maxLength: 40 },
      ),
      async (cases) => {
        const acts = cases.map(
          ({ lastDays: [first, ...rest], count, offset }) => {
            const lastDays = [first, ...rest.slice(0, count - 1)] as const;
            const limit = limitOf(lastDays);
            // Days around the turn, where an off-by-one would show.
            const day = Temporal.PlainDate.from(limit)
              .add({ days: offset })
              .toString();
            return { lastDays, limit, day };
          },
        );
        const statement = sql`
          SELECT ${inForceOn(REF, sql`d.day`)} AS in_force
            FROM jsonb_to_recordset(${JSON.stringify(
              acts.map(({ limit, day }, position) => ({
                position,
                day,
                country: "AUT",
                claim_cutoff: limit,
                status: "current",
                expression_kind: "unversioned",
                window_disposition: "effective",
              })),
            )}::text::jsonb) AS d(
              position integer, day date, country text, claim_cutoff date,
              status text, expression_kind text, window_disposition text,
              version_valid_from date, version_valid_to date)
           ORDER BY d.position
        `;
        const { sql: text, params } = DIALECT.sqlToQuery(statement);
        const { rows } = await client.query(text, params);
        const expected = acts.map(({ lastDays, day }) =>
          lastDays.some((lastDay) => day <= lastDay),
        );
        expect(rows).toEqual(
          expected.map((inForce) => ({ in_force: inForce })),
        );
        for (const [index, { limit, day }] of acts.entries()) {
          expect(
            versionStandingOn(
              {
                status: "current",
                versionValidFrom: null,
                versionValidTo: null,
                claimCutoff: limit,
              },
              day,
            ) === "current",
          ).toBe(expected.at(index) === true);
        }
      },
    ),
    { numRuns: 40 },
  );
});
