import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_INSTANCE,
  DECISION_INSTANCE_METADATA_KEY,
  type DecisionInstance,
} from "@stll/api-contract/decision-instance";

import { caseLawCourtDirectoryRanks } from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { courtWeight, courtWeightSql } from "@/api/lib/case-law/citation-score";
import {
  courtStanding,
  courtStandingSql,
  HIGHEST_COURT_WEIGHT,
  RANK,
  UNRANKED_COURT_RANK,
  usCourtDirectoryRankRows,
} from "@/api/lib/case-law/court-ranks";
import {
  courtWeightFromMap,
  decisionCourtStanding,
  decisionCourtStandingSql,
  decisionCourtWeight,
  decisionCourtWeightSql,
  decisionInstanceSql,
  NO_DECISION_INSTANCE_SQL,
} from "@/api/lib/case-law/court-weights";
import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import {
  authorityBlendSql,
  blendedRankSql,
  noCourtStandingSql,
  saturatedAuthoritySql,
} from "@/api/lib/legal-search/authority-sql";
import {
  AUTHORITY_PIVOT,
  blendStableCitationAuthority,
  courtStandingSignal,
  DEFAULT_AUTHORITY_WEIGHT,
  saturateAuthority,
} from "@/api/lib/legal-search/rerank";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// The authority blend runs in two runtimes: TypeScript on the corpus-index
// path, SQL on the Postgres paths, which have to score inside the statement
// so the cursor predicate can be the same expression as the ORDER BY. Parity
// is therefore asserted by *executing* the SQL and comparing it to
// `saturateAuthority()`, not by reading the fragment and believing it.

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db
      .insert(caseLawCourtDirectoryRanks)
      .values(usCourtDirectoryRankRows());
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await client.close();
});

/** Evaluate a scalar fragment in Postgres. */
const evaluate = async (
  expression: ReturnType<typeof sql>,
): Promise<number> => {
  const [row] = await db
    .select({ v: sql<number>`(${expression})::float8` })
    .from(sql`(SELECT 1) AS one`);
  return Number(row?.v);
};

const authorityLiteral = (value: number): ReturnType<typeof sql> =>
  sql`${sql.raw(value.toString())}::float8`;

test("the SQL saturation equals saturateAuthority(), value for value", async () => {
  for (const authority of [0, 0.25, AUTHORITY_PIVOT, 5, 40, 1000]) {
    const inPostgres = await evaluate(
      saturatedAuthoritySql(authorityLiteral(authority)),
    );
    expect(inPostgres).toBeCloseTo(saturateAuthority(authority), 12);
  }
});

test("the SQL saturation half-saturates at the pivot and stays below 1", async () => {
  expect(await evaluate(saturatedAuthoritySql(authorityLiteral(0)))).toBe(0);
  expect(
    await evaluate(saturatedAuthoritySql(authorityLiteral(AUTHORITY_PIVOT))),
  ).toBe(0.5);
  expect(
    await evaluate(saturatedAuthoritySql(authorityLiteral(1e6))),
  ).toBeLessThan(1);
  // A corrupt negative column cannot invert the signal in SQL either.
  expect(await evaluate(saturatedAuthoritySql(authorityLiteral(-5)))).toBe(0);
});

test("an authority of 5 adds less than the whole weight", async () => {
  const gained = await evaluate(authorityBlendSql(authorityLiteral(5)));
  // Raw authority would add 1.5 here and swamp the lexical score.
  expect(gained).toBeLessThan(DEFAULT_AUTHORITY_WEIGHT);
  expect(gained).toBeCloseTo(DEFAULT_AUTHORITY_WEIGHT * (5 / 6), 12);
});

test("the blended rank is the lexical score plus the bounded terms", async () => {
  const blended = await evaluate(
    blendedRankSql({
      authority: authorityLiteral(5),
      courtStanding: noCourtStandingSql(),
      lexicalRank: sql`0.5::float8`,
    }),
  );
  expect(blended).toBeCloseTo(0.5 + DEFAULT_AUTHORITY_WEIGHT * (5 / 6), 12);
  // Same arithmetic the TypeScript blend does for the same inputs, and a
  // corpus with no courts in it adds nothing for the court it does not have.
  expect(blended).toBeCloseTo(
    0.5 + DEFAULT_AUTHORITY_WEIGHT * saturateAuthority(5),
    12,
  );
});

test("the SQL court-standing scale equals courtStanding(), weight for weight", async () => {
  const weights = [
    UNRANKED_COURT_RANK.weight,
    ...new Set(Object.values(RANK).map(({ weight }) => weight)),
  ];
  // The declared weights, the gaps between them and beyond their ends.
  for (const weight of [...weights, 0, 6, 7, 9, 11]) {
    const inPostgres = await evaluate(
      courtStandingSql(sql`${sql.raw(String(weight))}::int`),
    );
    expect(inPostgres, String(weight)).toBeCloseTo(courtStanding(weight), 12);
  }
  // Integer division would collapse a place inside a tier to zero.
  expect(await evaluate(courtStandingSql(sql`2::int`))).toBeCloseTo(1 / 12, 12);
  // Clamped on both sides, as in TypeScript, so a registry row outside the
  // range cannot push the term past the weight the bound assumes.
  expect(await evaluate(courtStandingSql(sql`0::int`))).toBe(0);
  expect(courtStanding(0)).toBe(0);
  expect(await evaluate(courtStandingSql(sql`99::int`))).toBe(1);
  expect(courtStanding(99)).toBe(1);
});

test("a court stands at its tier's floor, raised by its weight's place within the tier", () => {
  const standingOf = (weight: number): number =>
    Math.round(courtStanding(weight) * 100) / 100;
  expect(HIGHEST_COURT_WEIGHT).toBe(RANK.constitutional.weight);
  expect({
    constitutional: standingOf(RANK.constitutional.weight),
    supreme: standingOf(RANK.supreme.weight),
    appeal: standingOf(RANK.appeal.weight),
    regional: standingOf(RANK.regional.weight),
    administrative: standingOf(RANK.administrative.weight),
    special: standingOf(RANK.special.weight),
    authoritySecondInstance: standingOf(
      RANK["authority-second-instance"].weight,
    ),
    authorityFirstInstance: standingOf(RANK["authority-first-instance"].weight),
    district: standingOf(RANK.district.weight),
    unranked: standingOf(UNRANKED_COURT_RANK.weight),
  }).toEqual({
    constitutional: 1,
    supreme: 0.67,
    appeal: 0.5,
    regional: 0.33,
    administrative: 0.17,
    special: 0.17,
    authoritySecondInstance: 0.17,
    authorityFirstInstance: 0.08,
    district: 0.08,
    unranked: 0,
  });
});

const UOHS = "Úřad pro ochranu hospodářské soutěže";

/**
 * Decisions the two runtimes must agree on: a ranked court in its own
 * jurisdiction, one no pattern matches, one whose country the registry does
 * not know, one named in another jurisdiction's language — the case that
 * exercises the cross-country fallback both sides walk in map order — and an
 * authority ranked by the instance it states, at each instance and at none.
 * Fixtures without an `instance` state none.
 */
const BLEND_FIXTURES: readonly {
  authority: number;
  country: string;
  court: string;
  courtId: string | null;
  instance?: DecisionInstance;
  lexical: number;
}[] = [
  {
    authority: 0,
    country: "CZE",
    court: "Ústavní soud",
    courtId: null,
    lexical: 0.5,
  },
  {
    authority: 1,
    country: "CZE",
    court: UOHS,
    courtId: null,
    instance: DECISION_INSTANCE.SECOND,
    lexical: 0.5,
  },
  {
    authority: 1,
    country: "CZE",
    court: UOHS,
    courtId: null,
    instance: DECISION_INSTANCE.FIRST,
    lexical: 0.5,
  },
  {
    authority: 1,
    country: "CZE",
    court: UOHS,
    courtId: null,
    lexical: 0.5,
  },
  // A stated instance on a court no instance-scoped row names changes nothing.
  {
    authority: 0,
    country: "CZE",
    court: "Nejvyšší správní soud",
    courtId: null,
    instance: DECISION_INSTANCE.SECOND,
    lexical: 0.5,
  },
  {
    authority: 2,
    country: "CZE",
    court: "Nejvyšší soud",
    courtId: null,
    lexical: 0.42,
  },
  {
    authority: 1,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    courtId: null,
    lexical: 0.9,
  },
  {
    authority: 0.3,
    country: "SVK",
    court: "Najvyšší súd Slovenskej republiky",
    courtId: null,
    lexical: 0.7,
  },
  {
    authority: 0,
    country: "CZE",
    court: "Sąd Najwyższy",
    courtId: null,
    lexical: 0.6,
  },
  {
    authority: 4,
    country: "XYZ",
    court: "A court nobody ranks",
    courtId: null,
    lexical: 0.1,
  },
  // A United States court at each directory tier, ranked by its id.
  {
    authority: 1,
    country: "USA",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    lexical: 0.3,
  },
  {
    authority: 1,
    country: "USA",
    court: "Court of Appeals for the First Circuit",
    courtId: "ca1",
    lexical: 0.3,
  },
  {
    authority: 1,
    country: "USA",
    court: "District Court, D. Massachusetts",
    courtId: "mad",
    lexical: 0.3,
  },
  {
    authority: 1,
    country: "USA",
    court: "United States Attorneys General",
    courtId: "ag",
    lexical: 0.3,
  },
];

/** The decisions columns the ranking paths read, for one fixture row. */
const decisionRowSql = ({
  country,
  court,
  courtId,
  instance,
}: (typeof BLEND_FIXTURES)[number]): ReturnType<typeof sql> => {
  const metadata = JSON.stringify(
    instance === undefined
      ? {}
      : { [DECISION_INSTANCE_METADATA_KEY]: instance },
  );
  return sql`(VALUES (${court}, ${country}, ${courtId}::text, ${metadata}::text::jsonb)) AS d(court, country, court_id, metadata)`;
};

test("the Postgres blend equals the TypeScript blend for the same decision", async () => {
  const map = courtWeightMapFromSeed();
  const courtStandingOfRow = decisionCourtStandingSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    courtIdColumn: "d.court_id",
    instanceColumn: decisionInstanceSql("d"),
    map,
  });

  const weights: number[] = [];
  for (const fixture of BLEND_FIXTURES) {
    const { authority, country, court, courtId, lexical } = fixture;
    const id = `${court}:${fixture.instance ?? "none"}`;
    const decision = {
      court,
      country,
      courtId,
      instance: fixture.instance ?? null,
    };
    weights.push(decisionCourtWeight(map, decision).weight);
    const [inTypeScript] = blendStableCitationAuthority({
      candidates: [{ id, score: lexical }],
      authorityById: new Map([[id, authority]]),
      signals: [
        courtStandingSignal(
          new Map([[id, decisionCourtStanding(map, decision)]]),
        ),
      ],
    });

    const scored = sql<number>`(${blendedRankSql({
      authority: authorityLiteral(authority),
      courtStanding: courtStandingOfRow,
      lexicalRank: sql`${sql.raw(lexical.toString())}::float8`,
    })})::float8`;
    const [row] = await db.select({ v: scored }).from(decisionRowSql(fixture));

    expect(Number(row?.v), id).toBeCloseTo(
      inTypeScript?.score ?? Number.NaN,
      12,
    );
  }
  // Not vacuous: the authority's instances weigh apart while an apex court
  // stating an instance weighs as it always does, and the USA fixtures span
  // the directory's ranks, apex first.
  expect(weights).toEqual([10, 3, 2, 2, 8, 8, 2, 8, 8, 1, 8, 5, 2, 1]);
});

test("the court standing reads the court's weight lookup once per row", () => {
  const columns = {
    countryColumn: "d.country",
    courtColumn: "d.court",
    courtIdColumn: "d.court_id",
    instanceColumn: decisionInstanceSql("d"),
    map: courtWeightMapFromSeed(),
  };
  const dialect = new PgDialect();
  const patternMatches = (rendered: string) => rendered.split("~*").length - 1;
  const weight = dialect.sqlToQuery(decisionCourtWeightSql(columns)).sql;
  const standing = dialect.sqlToQuery(decisionCourtStandingSql(columns)).sql;
  // Each pattern branch yields its standing as a constant, so the standing
  // carries exactly the weight's pattern tests, not one copy per band.
  expect(patternMatches(weight)).toBeGreaterThan(0);
  expect(patternMatches(standing)).toBe(patternMatches(weight));
});

test("at equal relevance, ÚOHS rozklad ranks above its first instance and below regional and higher courts, and the first instance ties district courts", async () => {
  const map = courtWeightMapFromSeed();
  const courtStandingOfRow = decisionCourtStandingSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    courtIdColumn: "d.court_id",
    instanceColumn: decisionInstanceSql("d"),
    map,
  });
  /** The search path's whole score for one Czech decision, all else equal. */
  const scoreOf = async (
    court: string,
    instance?: DecisionInstance,
  ): Promise<number> => {
    const [row] = await db
      .select({
        v: sql<number>`(${blendedRankSql({
          authority: authorityLiteral(1),
          courtStanding: courtStandingOfRow,
          lexicalRank: sql`0.5::float8`,
        })})::float8`,
      })
      .from(
        decisionRowSql({
          authority: 1,
          country: "CZE",
          court,
          courtId: null,
          ...(instance === undefined ? {} : { instance }),
          lexical: 0.5,
        }),
      );
    return Number(row?.v);
  };

  const courts = {
    supremeAdministrative: await scoreOf("Nejvyšší správní soud"),
    highCourt: await scoreOf("Vrchní soud v Praze"),
    regional: await scoreOf("Krajský soud v Brně"),
    municipal: await scoreOf("Městský soud v Praze"),
  };
  const rozklad = await scoreOf(UOHS, DECISION_INSTANCE.SECOND);
  const firstInstance = await scoreOf(UOHS, DECISION_INSTANCE.FIRST);
  const district = await scoreOf("Okresní soud v Kolíně");

  expect(rozklad).toBeGreaterThan(firstInstance);
  for (const [court, score] of Object.entries(courts)) {
    expect(score, court).toBeGreaterThan(rozklad);
  }
  expect(firstInstance).toBeCloseTo(district, 12);
});

test("Postgres resolves an overlapping court to the weight the lookup does", async () => {
  // Two jurisdictions whose patterns both match one court name, at different
  // ranks. The CASE takes its first true branch and the lookup takes its
  // first match, so they agree only while both walk the precedence order.
  const overlapping: CourtWeightMap = new Map([
    [
      "XBB",
      [
        {
          country: "XBB",
          pattern: /shared court/iu,
          instance: null,
          tier: 2,
          tierLabel: "regional",
          weight: 4,
        },
      ],
    ],
    [
      "XAA",
      [
        {
          country: "XAA",
          pattern: /shared court/iu,
          instance: null,
          tier: 4,
          tierLabel: "constitutional",
          weight: 10,
        },
      ],
    ],
  ]);
  const courtWeightOfRow = decisionCourtWeightSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    courtIdColumn: "d.court_id",
    instanceColumn: decisionInstanceSql("d"),
    map: overlapping,
  });

  // A country the registry does not rank, so both runtimes take the
  // cross-jurisdiction fallback rather than the scoped branch.
  const [row] = await db
    .select({ v: sql<number>`(${courtWeightOfRow})::float8` })
    .from(
      sql`(VALUES ('Shared Court', 'XZZ', NULL::text, NULL::jsonb)) AS d(court, country, court_id, metadata)`,
    );

  expect(Number(row?.v)).toBe(
    courtWeightFromMap(overlapping, {
      court: "Shared Court",
      country: "XZZ",
      instance: null,
    }).weight,
  );
  // The higher rank wins in both, though the map holds the lower one first.
  expect(Number(row?.v)).toBe(10);
});

test("an unseeded registry renders ranking SQL Postgres accepts", async () => {
  // Every registry-driven expression is a CASE over rows, and a CASE needs a
  // WHEN: an install whose registry table holds nothing has to rank at the
  // default rather than fail the statement it is interpolated into. Rendered
  // *and executed*, because the fault is a syntax error the renderer alone
  // cannot show.
  const empty: CourtWeightMap = new Map();
  const courtWeightOfRow = decisionCourtWeightSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    courtIdColumn: "d.court_id",
    instanceColumn: decisionInstanceSql("d"),
    map: empty,
  });
  const courtStandingOfRow = decisionCourtStandingSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    courtIdColumn: "d.court_id",
    instanceColumn: decisionInstanceSql("d"),
    map: empty,
  });
  const citingWeight = courtWeightSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    courtIdColumn: "d.court_id",
    instanceColumn: NO_DECISION_INSTANCE_SQL,
    entries: [],
  });

  const [row] = await db
    .select({
      ownWeight: sql<number>`(${courtWeightOfRow})::float8`,
      weight: sql<number>`(${citingWeight})::float8`,
      // The search path's whole score, which is where the weight lands.
      blended: sql<number>`(${blendedRankSql({
        authority: authorityLiteral(2),
        courtStanding: courtStandingOfRow,
        lexicalRank: sql`0.5::float8`,
      })})::float8`,
    })
    .from(
      sql`(VALUES ('Ústavní soud', 'CZE', NULL::text, NULL::jsonb)) AS d(court, country, court_id, metadata)`,
    );

  // The same default the TypeScript lookup falls back to for a court no row
  // ranks, which is every court while the registry is empty.
  const constitutional = {
    court: "Ústavní soud",
    country: "CZE",
    instance: null,
  };
  expect(Number(row?.ownWeight)).toBe(
    courtWeightFromMap(empty, constitutional).weight,
  );
  expect(Number(row?.weight)).toBe(courtWeight(constitutional, empty));
  expect(Number(row?.blended)).toBeCloseTo(
    0.5 + DEFAULT_AUTHORITY_WEIGHT * saturateAuthority(2),
    12,
  );
  // Not vacuous: the seeded registry ranks this court above that default, so
  // the assertions above cannot pass on a registry that ranked it after all.
  expect(
    courtWeightFromMap(courtWeightMapFromSeed(), constitutional).weight,
  ).toBeGreaterThan(Number(row?.ownWeight));
});

// Every Postgres ranking path, and what it feeds the blend. A path that scores
// authority any other way is the drift this whole module exists to prevent, so
// the set is asserted rather than trusted: `blendedRankSql` present, and no
// weight multiplied straight into an authority expression.
const RANKING_SQL_PATHS = {
  "../../handlers/case-law/decisions/search.ts": "d.citation_authority",
  "../../handlers/legislation/search.ts": "d.citation_authority",
  "./pg-fts-legal-provider.ts": "d.citation_authority",
} as const satisfies Record<string, string>;

const RAW_AUTHORITY_BLEND =
  /[\d.]+\s*\*\s*(?:ln\(|d\.citation_authority|cb\.authority)/u;

test("every Postgres ranking path scores authority through the shared fragment", async () => {
  const audited = await Promise.all(
    Object.entries(RANKING_SQL_PATHS).map(async ([path, authority]) => {
      const source = await Bun.file(`${import.meta.dir}/${path}`).text();
      return {
        path,
        blendedThrough:
          source.includes("blendedRankSql({") &&
          source.includes(`authority: sql\`${authority}\``),
        // The whole match, not a boolean, so a failure names the offender.
        rawAuthorityBlend: RAW_AUTHORITY_BLEND.exec(source)?.[0] ?? null,
      };
    }),
  );

  expect(audited).toEqual(
    Object.keys(RANKING_SQL_PATHS).map((path) => ({
      path,
      blendedThrough: true,
      rawAuthorityBlend: null,
    })),
  );
});

/**
 * Which court-weight expression each ranking path feeds the blend: the
 * registry lookup at the decision's stated instance for the two case-law
 * paths, the no-court constant for legislation. A path that stops resolving
 * the weight ranks a jurisdiction's apex court like any other, and one that
 * stops reading the instance ranks an authority's remedy like its first
 * decision: the drift the whole module exists to prevent.
 */
const RANKING_COURT_WEIGHT = {
  "../../handlers/case-law/decisions/search.ts": [
    "courtStanding: decisionCourtStandingSql({",
    'instanceColumn: decisionInstanceSql("d"),',
  ],
  "../../handlers/legislation/search.ts": [
    "courtStanding: noCourtStandingSql()",
  ],
  "./pg-fts-legal-provider.ts": [
    "courtStanding: decisionCourtStandingSql({",
    'instanceColumn: decisionInstanceSql("d"),',
  ],
} as const satisfies Record<keyof typeof RANKING_SQL_PATHS, readonly string[]>;

test("every Postgres ranking path resolves the court weight the same way", async () => {
  const audited = await Promise.all(
    Object.entries(RANKING_COURT_WEIGHT).map(async ([path, expressions]) => {
      const source = await Bun.file(`${import.meta.dir}/${path}`).text();
      return {
        path,
        resolvesWeight: expressions.every((expression) =>
          source.includes(expression),
        ),
      };
    }),
  );

  expect(audited).toEqual(
    Object.keys(RANKING_COURT_WEIGHT).map((path) => ({
      path,
      resolvesWeight: true,
    })),
  );
});
