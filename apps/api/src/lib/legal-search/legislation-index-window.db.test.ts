import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import {
  isEligibleLegislationExpression,
  LEGISLATION_APPLICABLE_EXPRESSION_KINDS,
  LEGISLATION_APPLICABLE_WINDOW_DISPOSITION,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import {
  isLegislationWindowStatus,
  LEGISLATION_DOCUMENT_STATUSES,
  LEGISLATION_WINDOW_STATUSES,
  type LegislationDocumentStatus,
} from "@stll/api-contract/legislation-status";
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
  eligibleAtOpening,
  inForceOn as servedInForceOn,
  legalDayAt,
  legislationStatusToday as servedStatusToday,
  type LegislationVersionRef,
  legislationVersionRefAt,
  type StoredWindow,
  versionSortKey as servedSortKey,
  versionStandingOn as servedStandingOn,
  windowAppliesOn as servedWindowAppliesOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import { legalDayFromToday } from "@/api/tests/helpers/legal-day";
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
  claim_cutoff date,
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
           ${servedWindowAppliesOn(legislationVersionRefAt("d"), sql`day.value::date`)} AS in_force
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
           ${servedStatusToday({ ...legislationVersionRefAt("d"), status: sql`stored.status` })} AS today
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

// From legislation-validity-window.ts at 1f2518dd8b7, with exports removed.
// Keep the original calls together so the oracle cannot pick up a new claim rule.
const UNVERSIONED_SORT_DATE = "0001-01-01";

const versionSortKey = (validFrom: SQLWrapper): SQL =>
  sql`coalesce(${validFrom}, DATE '${sql.raw(UNVERSIONED_SORT_DATE)}')`;

const APPLICABLE_KINDS_SQL = sql.raw(
  LEGISLATION_APPLICABLE_EXPRESSION_KINDS.map((kind) => `'${kind}'`).join(", "),
);
const APPLICABLE_DISPOSITION_SQL = sql.raw(
  `'${LEGISLATION_APPLICABLE_WINDOW_DISPOSITION}'`,
);

const eligibleExpression = (ref: LegislationVersionRef): SQL => sql`(
  ${ref.disposition} = ${APPLICABLE_DISPOSITION_SQL}
  AND ${ref.kind} IN (${APPLICABLE_KINDS_SQL})
)`;

const openedBy = (ref: LegislationVersionRef, asOf: SQLWrapper): SQL =>
  sql`(${ref.validFrom} IS NULL OR ${ref.validFrom} <= ${asOf})`;

const stillOpenOn = (ref: LegislationVersionRef, asOf: SQLWrapper): SQL =>
  sql`(${ref.validTo} IS NULL OR ${ref.validTo} > ${asOf})`;

const windowAppliesOn = (ref: LegislationVersionRef, asOf: SQLWrapper): SQL =>
  sql`(${asOf} IS NOT NULL AND ${eligibleExpression(ref)} AND ${openedBy(ref, asOf)} AND ${stillOpenOn(ref, asOf)})`;

const WINDOW_STATUSES_SQL = sql.raw(
  LEGISLATION_WINDOW_STATUSES.map((status) => `'${status}'`).join(", "),
);

const statusReadsFromWindow = (ref: LegislationVersionRef): SQL =>
  sql`(${ref.status} IN (${WINDOW_STATUSES_SQL}))`;

const inForceOn = (ref: LegislationVersionRef, asOf: SQLWrapper): SQL =>
  sql`(${windowAppliesOn(ref, asOf)} AND ${statusReadsFromWindow(ref)})`;

const inForceToday = (ref: LegislationVersionRef): SQL =>
  inForceOn(ref, legalDayAt(ref.country));

const versionStandingOn = (
  {
    status,
    versionValidFrom,
    versionValidTo,
  }: StoredWindow & { status: string },
  day: string,
): "current" | "not_yet_in_force" | "outdated" | "status_unknown" => {
  if (!isLegislationWindowStatus(status)) {
    return "status_unknown";
  }
  if (versionValidFrom !== null && versionValidFrom > day) {
    return "not_yet_in_force";
  }
  return versionValidTo === null || versionValidTo > day
    ? "current"
    : "outdated";
};

const legislationStatusToday = (
  ref: LegislationVersionRef,
): SQL<LegislationDocumentStatus> => sql<LegislationDocumentStatus>`(CASE
  WHEN NOT ${statusReadsFromWindow(ref)} THEN ${ref.status}
  WHEN ${legalDayAt(ref.country)} IS NULL THEN 'unknown'
  WHEN ${ref.validFrom} IS NOT NULL
    THEN CASE
      WHEN ${inForceToday(ref)} THEN 'current'
      ELSE 'historical'
    END
  ELSE ${ref.status}
END)`;

const claimTest =
  "wording selection and in-force claims at legal day offset %i";
test.each([-1, 0, 1])(claimTest, async (offset) => {
  const localDay = (days: number) => legalDayFromToday("CZE", days);
  const today = localDay(0);
  const earlier = localDay(-2);
  const later = localDay(2);
  const cutoffs = [null, ...[-1, 0, 1, 2, 3].map(localDay)];
  const versions = [null, earlier, later].flatMap((versionValidFrom) =>
    [null, earlier, later].flatMap((versionValidTo) =>
      LEGISLATION_WINDOW_DISPOSITIONS.flatMap((windowDisposition) =>
        LEGISLATION_EXPRESSION_KINDS.flatMap((expressionKind) =>
          LEGISLATION_DOCUMENT_STATUSES.flatMap((status) =>
            cutoffs.map((claimCutoff) => ({
              versionValidFrom,
              versionValidTo,
              windowDisposition,
              expressionKind,
              status,
              claimCutoff,
            })),
          ),
        ),
      ),
    ),
  );
  const ref = legislationVersionRefAt("d");
  const day = localDay(offset);
  const requested = offset === 0 ? undefined : sql`${day}::date`;
  const asOf = requested ?? legalDayAt(ref.country);
  const { rows } = await db.execute(sql`
    SELECT d.position,
           ${servedSortKey(ref.validFrom)} = ${versionSortKey(ref.validFrom)} AS same_key,
           ${servedWindowAppliesOn(ref, asOf)} = ${windowAppliesOn(ref, asOf)} AS same_window,
           ${eligibleAtOpening(ref)} AS opening, ${eligibleExpression(ref)} AS eligible,
           ${servedInForceOn(ref, asOf)} AS applies, ${inForceOn(ref, asOf)} AS original_force,
           ${servedStatusToday(ref)} AS status, ${legislationStatusToday(ref)} AS original_status
    FROM jsonb_to_recordset(${JSON.stringify(
      versions.map((row, position) => ({
        position,
        country: "CZE",
        version_valid_from: row.versionValidFrom,
        version_valid_to: row.versionValidTo,
        window_disposition: row.windowDisposition,
        expression_kind: row.expressionKind,
        status: row.status,
        claim_cutoff: row.claimCutoff,
      })),
    )}::text::jsonb) AS d(position integer, country text, version_valid_from date, version_valid_to date,
        window_disposition text, expression_kind text, status text, claim_cutoff date)
  `);
  expect(rows).toHaveLength(versions.length);
  for (const answer of v.parse(
    v.array(
      v.object({
        position: v.number(),
        same_key: v.boolean(),
        same_window: v.boolean(),
        opening: v.boolean(),
        eligible: v.boolean(),
        applies: v.boolean(),
        original_force: v.boolean(),
        status: v.string(),
        original_status: v.string(),
      }),
    ),
    rows,
  )) {
    const row =
      versions.at(answer.position) ?? panic("Missing generated version");
    const { versionValidFrom } = row;
    const claimCutoff = row.versionValidTo === null ? row.claimCutoff : null;
    const ended = claimCutoff !== null && day >= claimCutoff;
    expect({ row, day, answer }).toMatchObject({
      answer: {
        same_key: true,
        same_window: true,
        applies: !ended && answer.original_force,
        status:
          claimCutoff !== null &&
          today >= claimCutoff &&
          isLegislationWindowStatus(row.status)
            ? "unknown"
            : answer.original_status,
      },
    });
    if (versionValidFrom === later) {
      expect(answer.opening).toBe(answer.eligible && claimCutoff === null);
    }
    for (const requestedDay of [day, today, later]) {
      expect(servedStandingOn(row, requestedDay)).toBe(
        claimCutoff !== null && requestedDay >= claimCutoff
          ? "status_unknown"
          : versionStandingOn(row, requestedDay),
      );
    }
  }
});
