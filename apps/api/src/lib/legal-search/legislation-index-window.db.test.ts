import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import {
  isEligibleLegislationExpression,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import { Temporal } from "@stll/time";

import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  legislationEffectiveDateClause,
  legislationIndexEffectiveDate,
  legislationIndexWindow,
  legislationTodayWindow,
  legislationWindowClause,
} from "@/api/lib/legal-search/legislation-index-window";
import {
  legislationStatusToday,
  legislationVersionRefAt,
  windowAppliesOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The index's window against the rule PostgreSQL answers with, over every
 * combination of a window's edges, disposition and kind: a version PostgreSQL
 * would accept and the index leaves out is a statute a search cannot find.
 */

const WINDOW = CORPUS_INDEX_MANIFESTS.legislation_v4.projection.window;

const NOW = Temporal.Now.instant();
const TODAY = NOW.toZonedDateTimeISO("UTC").toPlainDate();
const dayFromToday = (days: number) => TODAY.add({ days }).toString();

/** Both sides of every edge the window is built from, and far past them. */
const DAYS = [
  "0500-01-01",
  "1699-12-31",
  WINDOW.floor,
  "1700-01-02",
  "1950-05-05",
  "1950-05-06",
  WINDOW.horizon,
  dayFromToday(-1),
  dayFromToday(0),
  dayFromToday(1),
  "2199-12-31",
  WINDOW.ceiling,
  "9999-12-31",
] as const;

const VERSIONS = [null, ...DAYS].flatMap((versionValidFrom) =>
  [null, ...DAYS].flatMap((versionValidTo) =>
    LEGISLATION_WINDOW_DISPOSITIONS.flatMap((windowDisposition) =>
      LEGISLATION_EXPRESSION_KINDS.map((expressionKind) => ({
        versionValidFrom,
        versionValidTo,
        windowDisposition,
        expressionKind,
      })),
    ),
  ),
);

const CLAUSE =
  /^valid_from:\[\* TO (?<openedBy>\S+)\] AND valid_until:\{(?<openOn>\S+) TO \*\}$/u;

/** The engine's reading of a clause: the start inclusive, the end exclusive. */
const indexMatches = (
  clause: string,
  version: (typeof VERSIONS)[number],
): boolean => {
  const bounds = CLAUSE.exec(clause)?.groups;
  if (bounds?.["openedBy"] === undefined || bounds["openOn"] === undefined) {
    return panic(`Not a window clause: ${clause}`);
  }
  const window = legislationIndexWindow(WINDOW, version);
  return (
    window.valid_from <= bounds["openedBy"] &&
    window.valid_until > bounds["openOn"]
  );
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

afterAll(async () => {
  await client.close();
});

const versionRows = sql`jsonb_to_recordset(${JSON.stringify(
  VERSIONS.map((version, position) => ({
    position,
    country: "CZE",
    version_valid_from: version.versionValidFrom,
    version_valid_to: version.versionValidTo,
    window_disposition: version.windowDisposition,
    expression_kind: version.expressionKind,
  })),
)}::text::jsonb) AS d(
  position integer,
  country text,
  version_valid_from date,
  version_valid_to date,
  window_disposition text,
  expression_kind text
)`;

const versionAt = (position: number) =>
  VERSIONS.at(position) ?? panic(`No version ${String(position)}`);

test("the index finds every version PostgreSQL holds in force on a date, and no dated one it does not", async () => {
  const { rows } = await db.execute(sql`
    SELECT d.position, day.value AS day,
           ${windowAppliesOn(legislationVersionRefAt("d"), sql`day.value::date`)} AS in_force
      FROM ${versionRows},
           jsonb_array_elements_text(${JSON.stringify(DAYS)}::text::jsonb) AS day(value)
  `);
  const answers = v.parse(
    v.array(
      v.object({
        position: v.number(),
        day: v.string(),
        in_force: v.boolean(),
      }),
    ),
    rows,
  );
  expect(answers).toHaveLength(VERSIONS.length * DAYS.length);
  expect(answers.some(({ in_force: inForce }) => inForce)).toBe(true);

  const within = (date: string | null) =>
    date === null || (date > WINDOW.floor && date < WINDOW.ceiling);
  const wrong = answers.filter(({ position, day, in_force: inForce }) => {
    const version = versionAt(position);
    const found = indexMatches(
      legislationWindowClause(WINDOW, { openedBy: day, openOn: day }),
      version,
    );
    if (inForce) {
      return !found;
    }
    // Outside the engine's range two days can share one value, and a version
    // with no stated start is left for PostgreSQL to judge.
    const exact =
      version.versionValidFrom !== null &&
      [version.versionValidFrom, version.versionValidTo, day].every(within);
    return exact && found;
  });
  expect(wrong).toEqual([]);
});

test("the index finds every version PostgreSQL shows as current today, on either side of midnight", async () => {
  const { rows } = await db.execute(sql`
    SELECT d.position, stored.status,
           ${legislationStatusToday({ ...legislationVersionRefAt("d"), status: sql`stored.status` })} AS today
      FROM ${versionRows},
           jsonb_array_elements_text(${JSON.stringify(LEGISLATION_DOCUMENT_STATUSES)}::text::jsonb) AS stored(status)
  `);
  const answers = v.parse(
    v.array(
      v.object({ position: v.number(), status: v.string(), today: v.string() }),
    ),
    rows,
  );
  const current = answers.filter(({ today }) => today === "current");
  expect(current.length).toBeGreaterThan(0);
  for (const hours of [-14, 0, 14]) {
    const clause = legislationWindowClause(
      WINDOW,
      legislationTodayWindow(NOW.add({ hours })),
    );
    expect(
      current.filter(
        ({ position }) => !indexMatches(clause, versionAt(position)),
      ),
    ).toEqual([]);
  }
});

test("a version that ended by the horizon is in the past era, whatever the day it is written", () => {
  for (const version of VERSIONS) {
    const { valid_until: until, window_era: era } = legislationIndexWindow(
      WINDOW,
      version,
    );
    expect([version, era]).toEqual([
      version,
      version.versionValidFrom !== null &&
      (!isEligibleLegislationExpression(version) ||
        (version.versionValidTo !== null &&
          version.versionValidTo <= WINDOW.horizon))
        ? "past"
        : "recent",
    ]);
    // What lets a later date skip every split of the past era.
    expect(era === "past").toBe(until <= WINDOW.horizon);
  }
});

const EFFECTIVE_DATE_CLAUSE =
  /^effective_date:\[(?<from>\S+) TO (?<to>\S+)\]$/u;

test("the index finds every version whose effective date PostgreSQL has between two dates, and no other within the range", () => {
  const within = (day: string) => day > WINDOW.floor && day < WINDOW.ceiling;
  for (const effectiveDate of DAYS) {
    const held = legislationIndexEffectiveDate(WINDOW, effectiveDate);
    for (const from of [undefined, ...DAYS]) {
      for (const to of [undefined, ...DAYS]) {
        const bounds = EFFECTIVE_DATE_CLAUSE.exec(
          legislationEffectiveDateClause(WINDOW, { from, to }),
        )?.groups;
        const { from: low = "", to: high = "" } = bounds ?? {};
        const found =
          held !== undefined &&
          (low === "*" || held >= low) &&
          (high === "*" || held <= high);
        // ISO dates of four-digit years compare as PostgreSQL's dates do.
        const wanted =
          (from === undefined || effectiveDate >= from) &&
          (to === undefined || effectiveDate <= to);
        const exact = [
          effectiveDate,
          from ?? effectiveDate,
          to ?? effectiveDate,
        ].every(within);
        if (wanted || exact) {
          expect([effectiveDate, from, to, found]).toEqual([
            effectiveDate,
            from,
            to,
            wanted,
          ]);
        }
      }
    }
  }
});

test("a date the index cannot order is refused, not written", () => {
  expect(() =>
    legislationIndexWindow(WINDOW, {
      versionValidFrom: "1.1.2014",
      versionValidTo: null,
      windowDisposition: "effective",
      expressionKind: "consolidation",
    }),
  ).toThrow("Legislation index date is not canonical");
});
