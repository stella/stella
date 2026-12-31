import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";
import {
  isEligibleLegislationExpression,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_MESSAGE,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import type {
  LegislationExpressionKind,
  LegislationWindowDisposition,
  LegislationWindowDispositionBasis,
} from "@stll/api-contract/legislation-expression";
import { LEGISLATION_LIST_VALIDITIES } from "@stll/api-contract/legislation-status";
import type { LegislationListValidity } from "@stll/api-contract/legislation-status";

import {
  legislationDocuments,
  legislationSearchDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  readStatuteByEliHandler,
  resolveStatuteExpression,
  resolveStoredWording,
} from "@/api/handlers/legislation/by-eli";
import { readStatuteBySlugHandler } from "@/api/handlers/legislation/by-slug";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import {
  listStatutesHandler,
  listValidity,
} from "@/api/handlers/legislation/list";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { createPublicLegislationRoute } from "@/api/handlers/legislation/public-routes";
import { resolveStatutesHandler } from "@/api/handlers/legislation/resolve";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { readLegislationShelf } from "@/api/handlers/legislation/shelf";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { selectDefaultVersionId } from "@/api/handlers/legislation/work-key";
import { createHttpApp } from "@/api/http/app";
import { mount } from "@/api/http/route";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { READ_STATUTE_PROJECTION } from "@/api/lib/chat/projections";
import { executedRows } from "@/api/lib/db/executed-rows";
import { wordingDate } from "@/api/lib/legal-search/legal-answer-basis";
import { legislationCountriesFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  eligibleExpression,
  inForceToday,
  legalDayAt,
  legislationStatusToday,
  legislationVersionRef,
  legislationVersionRefAt,
  windowAppliesOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import { resolveWorksAtDate } from "@/api/lib/legal-search/legislation-works-at-date";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { serializeToolResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { legalDayFromToday } from "@/api/tests/helpers/legal-day";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

// Every applicability read answers through one eligibility rule: only an
// effective window of an applicable kind says which text applied on a date.
// A version that never took effect, one whose publisher dates are
// inconsistent, a withdrawn tombstone and a promulgated text keep their dates
// as history, and no read may answer with them or let them hide a version
// that did apply.

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let legislationDb: LegislationReadDb;

const sourceId = createSafeId<"legislationSource">();

type Seed = {
  id?: SafeId<"legislationDocument">;
  eli: string;
  slug?: string;
  status?: "repealed" | "unknown";
  claimCutoff?: string;
  sourceId?: SafeId<"legislationSource">;
  language?: string;
  kind?: LegislationExpressionKind;
  disposition?: LegislationWindowDisposition;
  basis?: LegislationWindowDispositionBasis;
  from: string | null;
  to: string | null;
};

const seeds: Seed[] = [];

/** Registers a stored version and returns its id. */
const version = (seed: Seed): SafeId<"legislationDocument"> => {
  const id = seed.id ?? createSafeId<"legislationDocument">();
  seeds.push({ ...seed, id });
  return id;
};

const daysFromToday = (days: number): string => legalDayFromToday("CZE", days);

const shelfClaims = [-1, 0, 1, 2, 3].map((offset) =>
  version({
    eli: `CZ/2008/${String(740 + offset)}`,
    from: daysFromToday(offset),
    to: null,
    claimCutoff: daysFromToday(offset <= 0 ? 1 : 2 * offset - 2),
  }),
);

const claimDays = [-1, 0, 1].flatMap((offset) =>
  [null, daysFromToday(7)].map((to, index) => {
    const eli = `CZ/2008/${String(710 + 2 * offset + index)}`;
    const claimCutoff = daysFromToday(offset);
    const neighbour = version({ eli, from: "2008-01-01", to: "2009-01-01" });
    const id = version({ eli, from: "2009-01-01", to, claimCutoff });
    return {
      eli,
      id,
      neighbour,
      to,
      date: daysFromToday(0),
      expected: to !== null || offset > 0 ? "current" : "unknown",
    } as const;
  }),
);

/** Acts kept as one undated text: the limit is their only stated day. */
const undatedClaims = [-1, 0, 1].map((offset) => {
  const eli = `CZ/2008/${String(730 + offset)}`;
  const claimCutoff = daysFromToday(offset);
  return {
    eli,
    id: version({
      eli,
      kind: "unversioned",
      from: null,
      to: null,
      claimCutoff,
    }),
    claimCutoff,
    inForce: offset > 0,
  } as const;
});

// --- The two dated canaries ------------------------------------------------
//
// A Work whose publisher states two zero-length windows, stored reversed:
// each stated end is copied from the version before it. Nothing is inferred
// from the successors; the dates between each invalid version and its
// successor have no in-force reading.
const CANARY_ELI = "CZ/2006/110";
const CANARY_SLUG = "110-2006-sb-canary";
const canary = {
  first: version({
    eli: CANARY_ELI,
    slug: CANARY_SLUG,
    from: "2007-01-01",
    to: "2017-01-01",
  }),
  reversed2017: version({
    eli: CANARY_ELI,
    slug: CANARY_SLUG,
    disposition: "invalid-window",
    basis: "reversed",
    from: "2017-01-01",
    to: "2016-12-31",
  }),
  middle: version({
    eli: CANARY_ELI,
    slug: CANARY_SLUG,
    from: "2020-04-01",
    to: "2022-01-01",
  }),
  reversed2022: version({
    eli: CANARY_ELI,
    slug: CANARY_SLUG,
    disposition: "invalid-window",
    basis: "reversed",
    from: "2022-01-01",
    to: "2021-12-31",
  }),
  current: version({
    eli: CANARY_ELI,
    slug: CANARY_SLUG,
    from: "2022-04-01",
    to: null,
  }),
};

// An invalid version with no later effective successor: the effective
// version before it ended, so an ended-act fallback would answer with it.
const NO_SUCCESSOR_ELI = "CZ/2019/478";
const noSuccessor = {
  ended: version({
    eli: NO_SUCCESSOR_ELI,
    from: "2010-01-01",
    to: "2020-01-01",
  }),
  reversed: version({
    eli: NO_SUCCESSOR_ELI,
    disposition: "invalid-window",
    basis: "reversed",
    from: "2020-01-01",
    to: "2019-12-31",
  }),
};

// An invalid version followed by a promulgated text of its own language and
// by a consolidation in another language. Neither is a later version of the
// same consolidation history, so neither may mask the gap.
const SCOPED_ELI = "CZ/2001/1";
const scoped = {
  first: version({ eli: SCOPED_ELI, from: "2010-01-01", to: "2017-01-01" }),
  reversed: version({
    eli: SCOPED_ELI,
    disposition: "invalid-window",
    basis: "reversed",
    from: "2017-01-01",
    to: "2016-12-31",
  }),
  promulgated: version({
    eli: SCOPED_ELI,
    kind: "promulgated",
    from: "2017-06-01",
    to: null,
  }),
  english: version({
    eli: SCOPED_ELI,
    language: "en",
    from: "2017-06-01",
    to: "2018-01-01",
  }),
};

// Versions the publisher gave no start: they cannot be placed in time, so
// they sort below every dated version and name the gap exactly for the dates
// by which no dated version of their language had opened.
const MISSING_ONLY_ELI = "CZ/2002/2";
const missingOnly = version({
  eli: MISSING_ONLY_ELI,
  disposition: "invalid-window",
  basis: "missing-start",
  from: null,
  to: null,
});
// The last version ended on a day its publisher does not state.
const MISSING_END_ELI = "CZ/2002/4";
const missingEnd = {
  earlier: version({
    eli: MISSING_END_ELI,
    from: "2002-01-01",
    to: "2004-01-22",
  }),
  last: version({
    eli: MISSING_END_ELI,
    disposition: "invalid-window",
    basis: "missing-end",
    from: "2004-01-22",
    to: null,
  }),
};
const MISSING_BEFORE_DATED_ELI = "CZ/2002/3";
const missingBeforeDated = {
  missing: version({
    eli: MISSING_BEFORE_DATED_ELI,
    disposition: "invalid-window",
    basis: "missing-start",
    from: null,
    to: null,
  }),
  dated: version({
    eli: MISSING_BEFORE_DATED_ELI,
    from: "2015-01-01",
    to: null,
  }),
};

// Every consolidation the publisher flags as never in force.
const NEVER_ELI = "CZ/2005/78";
const neverInForce = version({
  eli: NEVER_ELI,
  disposition: "never-in-force",
  basis: "publisher-flag",
  from: "2006-01-01",
  to: null,
});

// An eligible wording open today whose publisher states no window status: the
// dates cover today, the statement does not say it applies.
const UNSTATED_ELI = "CZ/2007/55";
const unstated = version({
  eli: UNSTATED_ELI,
  status: "unknown",
  from: "2008-01-01",
  to: null,
});
// The same, opened two days ago: what the shelf would list as recently in force.
const unstatedRecent = version({
  eli: "CZ/2007/56",
  status: "unknown",
  from: daysFromToday(-2),
  to: null,
});
const UNSTATED_TERM = "unstatedstatusterm";

// A Work the corpus holds only as promulgated: no consolidation and no
// unversioned text. It reads as its text as promulgated from the day its
// window opens, labelled as such.
const PROMULGATED_ONLY_ELI = "CZ/2050/1";
const PROMULGATED_ONLY_SLUG = "promulgated-only-1";
const promulgatedOnly = version({
  eli: PROMULGATED_ONLY_ELI,
  slug: PROMULGATED_ONLY_SLUG,
  kind: "promulgated",
  from: "2015-01-01",
  to: null,
});

// The same text beside a consolidation that ended, and beside a withdrawn
// one: the Work holds a version of an applicable kind, so a date no
// consolidation covers stays uncovered.
const BESIDE_ENDED_ELI = "CZ/2050/2";
const BESIDE_ENDED_SLUG = "promulgated-beside-ended-2";
const besideEnded = {
  ended: version({
    eli: BESIDE_ENDED_ELI,
    slug: BESIDE_ENDED_SLUG,
    from: "2010-01-01",
    to: "2012-01-01",
  }),
  promulgated: version({
    eli: BESIDE_ENDED_ELI,
    slug: BESIDE_ENDED_SLUG,
    kind: "promulgated",
    from: "2010-06-01",
    to: null,
  }),
};
const BESIDE_WITHDRAWN_ELI = "CZ/2050/3";
version({
  eli: BESIDE_WITHDRAWN_ELI,
  disposition: "withdrawn",
  basis: "publisher-unlisted",
  from: "2010-01-01",
  to: null,
});
version({
  eli: BESIDE_WITHDRAWN_ELI,
  kind: "promulgated",
  from: "2010-06-01",
  to: null,
});

// --- The bypass matrix -----------------------------------------------------
//
// One shape per way a version can fail eligibility. For each: a Work holding
// only that version, with a window every read would otherwise match, and a
// Work where it opens after an eligible version it would otherwise hide.
const SHAPE_NAMES = [
  "never-in-force",
  "invalid-window",
  "withdrawn",
  "promulgated",
] as const;

type ShapeName = (typeof SHAPE_NAMES)[number];

const INELIGIBLE_SHAPES = {
  "never-in-force": {
    disposition: "never-in-force",
    basis: "publisher-flag",
  },
  "invalid-window": { disposition: "invalid-window", basis: "reversed" },
  withdrawn: { disposition: "withdrawn", basis: "publisher-unlisted" },
  promulgated: { kind: "promulgated" },
} as const satisfies Record<ShapeName, Partial<Seed>>;

const MATRIX_AS_OF = "2020-06-01";

/** The Works one shape is exercised on; see the matrix tests. */
const matrixWorks = (shape: ShapeName, index: number) => {
  const number = String(index + 1);
  const shaped = INELIGIBLE_SHAPES[shape];
  const alone = { eli: `CZ/2030/${number}`, slug: `matrix-alone-${number}` };
  const hiding = { eli: `CZ/2031/${number}`, slug: `matrix-hiding-${number}` };
  const upcomingHiding = `CZ/2034/${number}`;
  const recentHiding = `CZ/2035/${number}`;
  return {
    alone: {
      ...alone,
      id: version({ ...alone, ...shaped, from: "2010-01-01", to: null }),
    },
    hiding: {
      ...hiding,
      eligible: version({ ...hiding, from: "2010-01-01", to: null }),
      ineligible: version({
        ...hiding,
        ...shaped,
        from: "2015-01-01",
        to: null,
      }),
    },
    recent: version({
      eli: `CZ/2032/${number}`,
      ...shaped,
      from: daysFromToday(-5),
      to: null,
    }),
    upcoming: version({
      eli: `CZ/2033/${number}`,
      ...shaped,
      from: daysFromToday(5),
      to: null,
    }),
    upcomingHiding: {
      eligible: version({
        eli: upcomingHiding,
        from: daysFromToday(20),
        to: null,
      }),
      ineligible: version({
        eli: upcomingHiding,
        ...shaped,
        from: daysFromToday(5),
        to: null,
      }),
    },
    recentHiding: {
      eligible: version({
        eli: recentHiding,
        from: daysFromToday(-20),
        to: null,
      }),
      ineligible: version({
        eli: recentHiding,
        ...shaped,
        from: daysFromToday(-5),
        to: null,
      }),
    },
  };
};

type MatrixWorks = ReturnType<typeof matrixWorks>;

const matrix = SHAPE_NAMES.map(
  (shape, index) => [shape, matrixWorks(shape, index)] as const,
);

// The default-version ranking once put a never-in-force version with no
// dates first, because its empty window read as in force today.
const RANKING_ELI = "CZ/2040/1";
const ranking = {
  ended: version({ eli: RANKING_ELI, from: "2010-01-01", to: "2015-01-01" }),
  undatedNever: version({
    eli: RANKING_ELI,
    disposition: "never-in-force",
    basis: "publisher-flag",
    from: null,
    to: null,
  }),
};

const gapEli = "CZ/2010/481";
const repealEli = "CZ/2010/482";
const otherSourceId = createSafeId<"legislationSource">();
const halfEli = "CZ/2010/485";
version({ eli: halfEli, from: null, to: "2014-01-01" });
version({ eli: repealEli, language: "sk", from: "2016-01-01", to: null });
const splitEli = "CZ/2010/486";
version({ eli: splitEli, from: "2011-01-01", to: "2012-01-01" });
version({
  eli: splitEli,
  sourceId: otherSourceId,
  from: "2014-01-01",
  to: null,
});
const undatedEli = "CZ/2010/483";
version({ eli: gapEli, from: "2011-01-01", to: "2012-01-01" });
version({ eli: gapEli, from: "2014-01-01", to: "2015-01-01" });
const repealId = version({
  eli: repealEli,
  from: "2011-01-01",
  to: "2012-01-01",
  status: "repealed",
});
version({ eli: undatedEli, from: null, to: null, kind: "unversioned" });

// Stored, but of a country no read serves and no legal day is defined for.
const UNLISTED_ELI = "DE/2020/1";
const UNLISTED_TERM = "unlistedcountryterm";
const UNLISTED_UNDATED_ELI = "DE/2020/2";
/** One row with a stated window, and one kept as a single unversioned text. */
const unlisted = {
  dated: {
    id: createSafeId<"legislationDocument">(),
    eli: UNLISTED_ELI,
    versionValidFrom: daysFromToday(-1),
    expressionKind: "consolidation",
  },
  undated: {
    id: createSafeId<"legislationDocument">(),
    eli: UNLISTED_UNDATED_ELI,
    versionValidFrom: null,
    expressionKind: "unversioned",
  },
} as const;
const unlistedRows = Object.values(unlisted);

beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  await db.execute(sql.raw("SET TIME ZONE 'UTC'"));
  await db.execute(
    sql.raw(
      "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
    ),
  );
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "applicability-open",
    name: "Open statutes source",
  });
  await db.insert(legislationSources).values({
    id: otherSourceId,
    adapterKey: "applicability-other",
    name: "Second statutes source",
  });
  await db.insert(legislationDocuments).values(
    seeds.map((seed) => ({
      id: seed.id ?? createSafeId<"legislationDocument">(),
      sourceId: seed.sourceId ?? sourceId,
      eli: seed.eli,
      slug: seed.slug ?? null,
      title: `Act ${seed.eli}`,
      fulltext: `Text of ${seed.eli}`,
      country: "CZE",
      language: seed.language ?? "cs",
      documentType: "act",
      status: seed.status ?? "current",
      claimCutoff: seed.claimCutoff ?? null,
      versionValidFrom: seed.from,
      versionValidTo: seed.to,
      expressionKind: seed.kind ?? "consolidation",
      windowDisposition: seed.disposition ?? "effective",
      windowDispositionBasis: seed.basis ?? null,
    })),
  );

  await db.insert(legislationDocuments).values(
    unlistedRows.map((row) => ({
      ...row,
      sourceId,
      title: `Act ${UNLISTED_TERM}`,
      country: "DEU",
      language: "de",
      documentType: "act",
      status: "current" as const,
      versionValidTo: null,
      windowDisposition: "effective" as const,
    })),
  );
  await db.insert(legislationSearchDocuments).values(
    unlistedRows.map(({ id }) => ({
      documentId: id,
      searchableText: UNLISTED_TERM,
      language: "de",
      regconfig: "simple",
      tsv: sql`to_tsvector('simple', ${UNLISTED_TERM})`,
    })),
  );
  await db.insert(legislationSearchDocuments).values(
    [unstated, unstatedRecent].map((documentId) => ({
      documentId,
      searchableText: UNSTATED_TERM,
      language: "cs",
      regconfig: "simple",
      tsv: sql`to_tsvector('simple', ${UNSTATED_TERM})`,
    })),
  );

  legislationDb = async (read) =>
    await withPublicLawReaderRole(
      db,
      async (tx) =>
        // SAFETY: this PGlite transaction executes under the production
        // public-law role and exposes the same read surface to the callback.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded role transaction stands in for LegislationReadTransaction
        await read(tx as unknown as LegislationReadTransaction),
    );
});

afterAll(async () => {
  if (client !== undefined) {
    await client.close();
  }
});

// --- Helpers ---------------------------------------------------------------

const idOf = (result: unknown): string | null =>
  typeof result === "object" && result !== null && "id" in result
    ? String(result.id)
    : null;

const readEli = async (eli: string, asOf?: string) =>
  await readStatuteByEliHandler(
    { eli, ...(asOf === undefined ? {} : { asOf }) },
    legislationDb,
  );

const readSlug = async (slug: string, asOf?: string) =>
  await readStatuteBySlugHandler({
    legislationDb,
    params: { slug },
    query: {
      country: "CZE",
      window: "whole",
      ...(asOf === undefined ? {} : { asOf }),
    },
  });

const resolveOne = async (eli: string, asOf: string) => {
  const { items } = await resolveStatutesHandler(
    { works: [{ country: "CZE", eli, asOf }] },
    legislationDb,
  );
  const [item] = items;
  if (item === undefined) {
    throw new Error("resolve answered no item");
  }
  return { id: item.statute?.id ?? null, reason: item.unresolvedReason };
};

/** The status batch resolve, the provision reads and the document each state. */
const statedStatuses = async (
  eli: string,
  id: SafeId<"legislationDocument">,
) => {
  const { items } = await resolveStatutesHandler(
    { works: [{ country: "CZE", eli, asOf: "2010-01-01" }] },
    legislationDb,
  );
  const versions = await readLegislationProvisionVersions({
    documentIds: [id],
    legislationDb,
    surface: "pages",
  });
  const document = await readPublicLegislationHandler(
    id,
    legislationDb,
    "pages",
  );
  return {
    resolved: items.map(({ statute }) => statute?.status ?? null),
    provision: versions.map(({ documentStatus }) => documentStatus),
    document: "status" in document ? document.status : null,
  };
};

const worksAtDate = async (
  eli: string,
  asOf: string,
  countries: readonly string[] = legislationCountriesFor("search"),
) =>
  await legislationDb(
    async (tx) =>
      await resolveWorksAtDate(
        tx,
        [{ key: eli, country: "CZE", eli, asOf }],
        countries,
      ),
  );

const listPageSchema = v.object({
  items: v.array(
    v.object({
      id: v.string(),
      eli: v.string(),
      claimCutoff: v.optional(v.string()),
      status: v.string(),
      validity: v.string(),
      amendmentCount: v.number(),
    }),
  ),
});

const listed = async (
  query: {
    asOf?: string;
    validity?: LegislationListValidity;
  } = {},
) =>
  v.parse(
    listPageSchema,
    await listStatutesHandler(
      { country: "CZE", limit: 100, ...query },
      legislationDb,
    ),
  ).items;

const inconsistentBody = (
  versions: readonly {
    id: string;
    language: string;
    from: string | null;
    to: string | null;
    basis: LegislationWindowDispositionBasis;
  }[],
) => ({
  code: 404,
  response: {
    code: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
    message: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_MESSAGE,
    versions: versions.map((entry) => ({
      id: entry.id,
      language: entry.language,
      versionValidFrom: entry.from,
      versionValidTo: entry.to,
      basis: entry.basis,
    })),
  },
});

// --- Equivalence -----------------------------------------------------------

const WINDOW_EDGES = [null, "2014-01-01", "2016-01-01", "2018-01-01"] as const;
const PROBE_DATES = [
  "2013-12-31",
  "2014-01-01",
  "2015-06-01",
  "2015-12-31",
  "2016-01-01",
  "2017-01-01",
  "2018-01-01",
  "2019-01-01",
] as const;

/** The window rule every reader applied before eligibility existed. */
const previousInForceOn = (
  from: string | null,
  to: string | null,
  asOf: string,
): boolean => (from === null || from <= asOf) && (to === null || to > asOf);

describe("the eligibility rule", () => {
  test("agrees with the previous window rule for every eligible version, and answers nothing for any other", async () => {
    const cases = LEGISLATION_EXPRESSION_KINDS.flatMap((kind) =>
      LEGISLATION_WINDOW_DISPOSITIONS.flatMap((disposition) =>
        WINDOW_EDGES.flatMap((from) =>
          WINDOW_EDGES.flatMap((to) =>
            PROBE_DATES.map((asOf) => ({ kind, disposition, from, to, asOf })),
          ),
        ),
      ),
    );
    const row = legislationVersionRefAt("w");
    const values = sql.join(
      cases.map(
        (entry, index) =>
          sql`(${index}::int, ${entry.from}::date, ${entry.to}::date, ${entry.disposition}::text, ${entry.kind}::text, ${entry.asOf}::date)`,
      ),
      sql`, `,
    );
    const answered = await legislationDb(async (tx) =>
      executedRows(
        await tx.execute(sql`
          SELECT w.i AS i,
                 ${windowAppliesOn(row, sql`w.as_of`)} AS in_force,
                 ${eligibleExpression(row)} AS eligible
            FROM (VALUES ${values})
              AS w(i, version_valid_from, version_valid_to, window_disposition, expression_kind, as_of)
           ORDER BY w.i
        `),
      ).map((result) =>
        v.parse(
          v.object({
            i: v.number(),
            in_force: v.boolean(),
            eligible: v.boolean(),
          }),
          result,
        ),
      ),
    );

    expect(answered).toHaveLength(cases.length);
    const eligibleCases = cases.filter((entry) =>
      isEligibleLegislationExpression({
        expressionKind: entry.kind,
        windowDisposition: entry.disposition,
      }),
    );
    // Both sides of the rule are reached: some versions apply, some never.
    expect(eligibleCases.length).toBeGreaterThan(0);
    expect(eligibleCases.length).toBeLessThan(cases.length);

    for (const [index, entry] of cases.entries()) {
      const eligible = isEligibleLegislationExpression({
        expressionKind: entry.kind,
        windowDisposition: entry.disposition,
      });
      expect({ entry, eligible: answered[index]?.eligible }).toEqual({
        entry,
        eligible,
      });
      expect(
        wordingDate(
          { versionValidFrom: entry.from, versionValidTo: entry.to },
          entry.asOf,
        ),
      ).toBe(
        entry.from !== null &&
          entry.asOf >= entry.from &&
          (entry.to === null || entry.asOf < entry.to)
          ? "dated_wording"
          : "date_unchecked",
      );
      expect({ entry, inForce: answered[index]?.in_force }).toEqual({
        entry,
        inForce:
          eligible && previousInForceOn(entry.from, entry.to, entry.asOf),
      });
    }
  });
});

// --- Canaries --------------------------------------------------------------

/** Every read on a canary date names the inconsistent version. */
const canaryTest = ({
  asOf,
  responsible,
}: {
  asOf: string;
  responsible: { id: string; from: string; to: string };
}) => {
  test(`on ${asOf} every read names the inconsistent version, never another text`, async () => {
    const expected = inconsistentBody([
      { ...responsible, language: "cs", basis: "reversed" },
    ]);
    expect(await readEli(CANARY_ELI, asOf)).toMatchObject(expected);
    expect(await readSlug(CANARY_SLUG, asOf)).toMatchObject(expected);
    expect(await resolveOne(CANARY_ELI, asOf)).toEqual({
      id: null,
      reason: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
    });
    const batch = await worksAtDate(CANARY_ELI, asOf);
    expect(batch.idByKey.has(CANARY_ELI)).toBe(false);
    expect(batch.inconsistentKeys.has(CANARY_ELI)).toBe(true);
  });
};

describe("the dated canaries", () => {
  canaryTest({
    asOf: "2018-06-01",
    responsible: {
      id: canary.reversed2017,
      from: "2017-01-01",
      to: "2016-12-31",
    },
  });
  canaryTest({
    asOf: "2022-02-01",
    responsible: {
      id: canary.reversed2022,
      from: "2022-01-01",
      to: "2021-12-31",
    },
  });

  test("the versions around the gaps still answer their own dates", async () => {
    expect(idOf(await readEli(CANARY_ELI, "2016-06-01"))).toBe(canary.first);
    expect(idOf(await readEli(CANARY_ELI, "2021-01-01"))).toBe(canary.middle);
    expect(idOf(await readEli(CANARY_ELI, "2022-06-01"))).toBe(canary.current);
    expect(await resolveOne(CANARY_ELI, "2021-01-01")).toEqual({
      id: canary.middle,
      reason: null,
    });
  });
});

describe("the country list a surface resolves to", () => {
  // No production country is pages-only today, so the lists are passed as a
  // page read and a search read would pass them when one is.
  test("a version answers only for a caller whose surface publishes its country", async () => {
    const asOf = "2021-01-01";
    const pagesOnly = ["CZE"];
    const searchWithout = ["SVK"];
    expect(
      (await worksAtDate(CANARY_ELI, asOf, pagesOnly)).idByKey.get(CANARY_ELI),
    ).toBe(canary.middle);
    expect(
      (await worksAtDate(CANARY_ELI, asOf, searchWithout)).idByKey.size,
    ).toBe(0);
    // The gap reason is read against the same list: an excluded country
    // reports no reason either.
    expect(
      (await worksAtDate(NO_SUCCESSOR_ELI, asOf, searchWithout))
        .inconsistentKeys.size,
    ).toBe(0);
  });
});

describe("the gap reason", () => {
  test("an invalid version with no later effective successor answers the gap, not the ended version before it", async () => {
    const asOf = "2021-06-01";
    expect(await readEli(NO_SUCCESSOR_ELI, asOf)).toMatchObject(
      inconsistentBody([
        {
          id: noSuccessor.reversed,
          language: "cs",
          from: "2020-01-01",
          to: "2019-12-31",
          basis: "reversed",
        },
      ]),
    );
    expect(await resolveOne(NO_SUCCESSOR_ELI, asOf)).toEqual({
      id: null,
      reason: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
    });
    const batch = await worksAtDate(NO_SUCCESSOR_ELI, asOf);
    expect(batch.idByKey.get(NO_SUCCESSOR_ELI)).toBeUndefined();
    expect(batch.inconsistentKeys.has(NO_SUCCESSOR_ELI)).toBe(true);
    // Before the invalid version opened, the ended act answers as ever.
    expect(await resolveOne(NO_SUCCESSOR_ELI, "2015-01-01")).toEqual({
      id: noSuccessor.ended,
      reason: null,
    });
  });

  test("a promulgated text or another language's consolidation does not mask the gap", async () => {
    const asOf = "2018-06-01";
    expect(await readEli(SCOPED_ELI, asOf)).toMatchObject(
      inconsistentBody([
        {
          id: scoped.reversed,
          language: "cs",
          from: "2017-01-01",
          to: "2016-12-31",
          basis: "reversed",
        },
      ]),
    );
    // The English consolidation ended before the date, so an ended-act
    // fallback would answer with it; the gap outranks that fallback.
    const batch = await worksAtDate(SCOPED_ELI, asOf);
    expect(batch.idByKey.get(SCOPED_ELI)).toBeUndefined();
    expect(batch.inconsistentKeys.has(SCOPED_ELI)).toBe(true);
    // The other language's own history still answers where it applies.
    expect(idOf(await readEli(SCOPED_ELI, "2017-09-01"))).toBe(scoped.english);
    expect(scoped.promulgated).not.toBe(scoped.english);
  });

  test("a version with no stated start names the gap for every date no dated version of its language had opened by", async () => {
    const onlyMissing = inconsistentBody([
      {
        id: missingOnly,
        language: "cs",
        from: null,
        to: null,
        basis: "missing-start",
      },
    ]);
    expect(await readEli(MISSING_ONLY_ELI, "1990-01-01")).toMatchObject(
      onlyMissing,
    );
    expect(await readEli(MISSING_ONLY_ELI, "2030-01-01")).toMatchObject(
      onlyMissing,
    );
    expect(await resolveOne(MISSING_ONLY_ELI, "2015-01-01")).toEqual({
      id: null,
      reason: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
    });

    expect(await readEli(MISSING_BEFORE_DATED_ELI, "2010-01-01")).toMatchObject(
      inconsistentBody([
        {
          id: missingBeforeDated.missing,
          language: "cs",
          from: null,
          to: null,
          basis: "missing-start",
        },
      ]),
    );
    expect(idOf(await readEli(MISSING_BEFORE_DATED_ELI, "2016-01-01"))).toBe(
      missingBeforeDated.dated,
    );
  });

  test("a version that ended on no stated day is never the text in force", async () => {
    expect(idOf(await readEli(MISSING_END_ELI, "2004-01-21"))).toBe(
      missingEnd.earlier,
    );
    for (const asOf of [
      "2004-01-22",
      "2004-01-23",
      "2010-01-01",
      daysFromToday(0),
    ]) {
      expect(await readEli(MISSING_END_ELI, asOf)).toMatchObject(
        inconsistentBody([
          {
            id: missingEnd.last,
            language: "cs",
            from: "2004-01-22",
            to: null,
            basis: "missing-end",
          },
        ]),
      );
      expect(await resolveOne(MISSING_END_ELI, asOf)).toEqual({
        id: null,
        reason: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
      });
    }
    // The day before the last version opened, the earlier one was in force.
    const standing = {
      "2004-01-21": "in-force",
      "2004-01-22": "unknown",
      "2004-01-23": "unknown",
      [daysFromToday(0)]: "unknown",
    } as const satisfies Record<string, LegislationListValidity>;
    for (const [asOf, expected] of Object.entries(standing)) {
      for (const validity of LEGISLATION_LIST_VALIDITIES) {
        const found = (await listed({ asOf, validity })).filter(
          ({ eli }) => eli === MISSING_END_ELI,
        );
        expect({ asOf, validity, found }).toMatchObject({
          asOf,
          validity,
          found:
            validity === expected
              ? [{ id: missingEnd.earlier, validity: expected }]
              : [],
        });
      }
    }
  });

  test("a Work with a never-in-force wording is uncovered, not inconsistent", async () => {
    expect(await readEli(NEVER_ELI, "2010-01-01")).toMatchObject({
      code: 404,
      response: {
        reason: "no_stored_wording",
      },
    });
    expect(await resolveOne(NEVER_ELI, "2010-01-01")).toEqual({
      id: null,
      reason: null,
    });
    expect(
      (await listed()).find((item) => item.id === neverInForce)?.validity,
    ).toBe("never-in-force");
  });

  test("a wording whose publisher states no window status is never listed in force", async () => {
    expect(
      (await listed()).find((item) => item.id === unstated)?.validity,
    ).toBe("unknown");
    expect(
      (await listed({ validity: "in-force" })).map((item) => item.id),
    ).not.toContain(unstated);
    // It is still the wording on record for its window.
    expect(await resolveOne(UNSTATED_ELI, "2010-01-01")).toEqual({
      id: unstated,
      reason: null,
    });
    // Every read that serves it says so, whatever its window covers.
    expect(await statedStatuses(UNSTATED_ELI, unstated)).toEqual({
      resolved: ["unknown"],
      provision: ["unknown"],
      document: "unknown",
    });
  });

  test("a wording whose publisher states no window status is never shelved or searched as in force", async () => {
    const idsOf = (answer: unknown) =>
      v
        .parse(
          v.object({ items: v.array(v.object({ documentId: v.string() })) }),
          answer,
        )
        .items.map(({ documentId }) => documentId);
    const shelf = await readLegislationShelf({ legislationDb, country: "CZE" });
    expect(shelf.recentlyInForce.map((item) => item.id)).not.toContain(
      unstatedRecent,
    );
    const search = async (asOf?: string) =>
      await searchLegislationHandler(
        {
          query: UNSTATED_TERM,
          limit: 20,
          ...(asOf === undefined ? {} : { asOf }),
        },
        legislationDb,
        "unobserved",
        {
          loadSearchConfigs: async () => [
            {
              regconfig: "simple",
              useUnaccent: false,
              includeDefault: true,
              languages: [],
            },
          ],
        },
      );
    // Undated search still finds the wording on record; a date asks which
    // wording was in force then, and the publisher does not say.
    expect(idsOf(await search())).toEqual(
      expect.arrayContaining([String(unstated), String(unstatedRecent)]),
    );
    expect(idsOf(await search("2010-01-01"))).toEqual([]);
    expect(idsOf(await search(daysFromToday(0)))).toEqual([]);
  });
});

// --- Promulgated-only Works ----------------------------------------------

const resolveEli = async (eli: string, asOf?: string) =>
  await resolveStatuteExpression(
    { eli, ...(asOf === undefined ? {} : { asOf }) },
    legislationDb,
    "pages",
  );

const kindOf = (result: unknown): unknown =>
  typeof result === "object" && result !== null && "expressionKind" in result
    ? result.expressionKind
    : null;

describe("a Work held only as promulgated", () => {
  test("reads as its text as promulgated, without a date and on any date from its publication", async () => {
    for (const asOf of [undefined, "2015-01-01", "2020-06-01"]) {
      expect(await resolveEli(PROMULGATED_ONLY_ELI, asOf)).toEqual({
        type: "promulgated-only",
        asOf: asOf ?? daysFromToday(0),
        id: promulgatedOnly,
      });
      const byEli = await readEli(PROMULGATED_ONLY_ELI, asOf);
      expect([idOf(byEli), kindOf(byEli)]).toEqual([
        promulgatedOnly,
        "promulgated",
      ]);
      const bySlug = await readSlug(PROMULGATED_ONLY_SLUG, asOf);
      expect([idOf(bySlug), kindOf(bySlug)]).toEqual([
        promulgatedOnly,
        "promulgated",
      ]);
      // Neither address may present the promulgated text as a dated wording.
      for (const read of [byEli, bySlug]) {
        expect(read).toMatchObject({ wordingCheck: "original_wording" });
      }
    }
  });

  test("an undated read of an act no stored wording covers today does not claim today's wording", async () => {
    for (const read of [
      await readEli(BESIDE_ENDED_ELI),
      await readSlug(BESIDE_ENDED_SLUG),
    ]) {
      expect(read).not.toMatchObject({ wordingCheck: "dated_wording" });
    }
  });

  test("a date before its publication stays uncovered", async () => {
    expect(await resolveEli(PROMULGATED_ONLY_ELI, "2014-12-31")).toMatchObject({
      type: "uncovered-date",
    });
    expect(idOf(await readEli(PROMULGATED_ONLY_ELI, "2014-12-31"))).toBeNull();
    expect(
      idOf(await readSlug(PROMULGATED_ONLY_SLUG, "2014-12-31")),
    ).toBeNull();
  });

  test("it is never what applied: the batch resolve and dated citations still find no text", async () => {
    expect(await resolveOne(PROMULGATED_ONLY_ELI, "2020-06-01")).toMatchObject({
      id: null,
    });
    expect(
      (await worksAtDate(PROMULGATED_ONLY_ELI, "2020-06-01")).idByKey.size,
    ).toBe(0);
  });

  test("beside any consolidation, ended or withdrawn, a date none covers stays uncovered", async () => {
    // The promulgated text in each Work has the window that answers a
    // Work held only as promulgated on this date (see above).
    for (const eli of [BESIDE_ENDED_ELI, BESIDE_WITHDRAWN_ELI]) {
      expect(await resolveEli(eli, "2020-06-01")).toMatchObject({
        type: "uncovered-date",
      });
      expect(idOf(await readEli(eli, "2020-06-01"))).toBeNull();
    }
    expect(idOf(await readSlug(BESIDE_ENDED_SLUG, "2020-06-01"))).toBeNull();
    // The consolidation still answers its own dates.
    expect(await resolveEli(BESIDE_ENDED_ELI, "2011-01-01")).toEqual({
      type: "expression",
      asOf: "2011-01-01",
      id: besideEnded.ended,
    });
  });
});

// --- Bypass matrix ---------------------------------------------------------

/** One shape's row of the bypass matrix, across every applicability read. */
const matrixTests = (shape: ShapeName, works: MatrixWorks) => {
  test(`${shape}: the point-in-time reads never answer with it as the text in force`, async () => {
    const resolved = await resolveStatuteExpression(
      { eli: works.alone.eli, asOf: MATRIX_AS_OF },
      legislationDb,
      "pages",
    );
    expect(resolved).not.toMatchObject({ type: "expression" });
    if (shape === "promulgated") {
      // A Work held only as promulgated reads as that text, never as the
      // text in force; see "a Work held only as promulgated".
      expect(resolved).toEqual({
        type: "promulgated-only",
        asOf: MATRIX_AS_OF,
        id: works.alone.id,
      });
    } else {
      expect(idOf(await readEli(works.alone.eli, MATRIX_AS_OF))).toBeNull();
      expect(idOf(await readSlug(works.alone.slug, MATRIX_AS_OF))).toBeNull();
    }
    expect((await resolveOne(works.alone.eli, MATRIX_AS_OF)).id).toBeNull();
    expect(
      (await worksAtDate(works.alone.eli, MATRIX_AS_OF)).idByKey.size,
    ).toBe(0);
  });

  test(`${shape}: opening later, it hides no version that applies`, async () => {
    const { eligible } = works.hiding;
    expect(idOf(await readEli(works.hiding.eli, MATRIX_AS_OF))).toBe(eligible);
    expect(idOf(await readSlug(works.hiding.slug, MATRIX_AS_OF))).toBe(
      eligible,
    );
    // Without a date the default version answers.
    expect(idOf(await readSlug(works.hiding.slug))).toBe(eligible);
    expect(await resolveOne(works.hiding.eli, MATRIX_AS_OF)).toEqual({
      id: eligible,
      reason: null,
    });
    expect(
      (await worksAtDate(works.hiding.eli, MATRIX_AS_OF)).idByKey.get(
        works.hiding.eli,
      ),
    ).toBe(eligible);
  });

  test(`${shape}: the listing never shows it as in force, nor lets it replace the version that is`, async () => {
    const items = await listed();
    const alone = items.find((item) => item.id === works.alone.id);
    if (shape === "withdrawn") {
      expect(alone).toBeUndefined();
    } else {
      expect(alone?.validity).toBe(
        shape === "never-in-force" ? "never-in-force" : "unknown",
      );
    }
    const hiding = items.find((item) => item.id === works.hiding.eligible);
    expect(hiding).toMatchObject({ validity: "in-force", amendmentCount: 0 });
    expect(items.map((item) => item.id)).not.toContain(works.hiding.ineligible);

    const inForce = (await listed({ validity: "in-force" })).map(
      (item) => item.id,
    );
    expect(inForce).not.toContain(works.alone.id);
    expect(inForce).toContain(works.hiding.eligible);
  });

  test(`${shape}: the shelf neither lists it nor lets it hide the next version that will apply`, async () => {
    const shelf = await readLegislationShelf({
      legislationDb,
      country: "CZE",
    });
    const recent = shelf.recentlyInForce.map((item) => item.id);
    const upcoming = shelf.enteringIntoForce.map((item) => item.id);
    expect(recent).not.toContain(works.recent);
    expect(recent).not.toContain(works.recentHiding.ineligible);
    expect(recent).toContain(works.recentHiding.eligible);
    expect(upcoming).not.toContain(works.upcoming);
    expect(upcoming).not.toContain(works.upcomingHiding.ineligible);
    expect(upcoming).toContain(works.upcomingHiding.eligible);
  });

  if (shape === "withdrawn") {
    test("withdrawn: it is never a Work's default", async () => {
      expect(
        await legislationDb(
          async (tx) =>
            await selectDefaultVersionId(
              tx,
              {
                sourceId,
                eli: works.alone.eli,
                language: "cs",
              },
              "pages",
            ),
        ),
      ).toBeNull();
    });
  }
};

describe("no applicability read answers with a version that cannot apply", () => {
  for (const [shape, works] of matrix) {
    matrixTests(shape, works);
  }

  test("the default version is one that applies whenever the Work has one", async () => {
    // Neither applies today; the never-in-force one has no dates at all,
    // which the previous rule read as in force on every date.
    expect(ranking.undatedNever).not.toBe(ranking.ended);
    expect(
      await legislationDb(
        async (tx) =>
          await selectDefaultVersionId(
            tx,
            {
              sourceId,
              eli: RANKING_ELI,
              language: "cs",
            },
            "pages",
          ),
      ),
    ).toBe(ranking.ended);
  });
});

describe("stored wording evidence across the public route and read_statute", () => {
  const server = serveForTest(
    createHttpApp({
      middleware: [],
      routes: mount(
        [
          createPublicLegislationRoute(
            async (read) => await legislationDb(read),
          ),
        ],
        {
          prefix: STELLA_API_VERSION_PREFIX,
          middleware: [],
        },
      ),
    }),
  );
  afterAll(async () => {
    await server.stop();
  });

  const testDependencies = {
    resolveStatuteExpression: async (query, _db, surface) =>
      await resolveStatuteExpression(query, legislationDb, surface),
    readPublicLegislationHandler: async (id, _db, surface, options) =>
      await readPublicLegislationHandler(id, legislationDb, surface, options),
    listStatuteVersionsHandler: async (options) =>
      await listStatuteVersionsHandler({ ...options, legislationDb }),
  } satisfies NonNullable<AuthorizedMcpRequestContext["testDependencies"]>;

  test.each(claimDays)(
    "the claim for $eli leaves the wording and its neighbour readable",
    async ({ eli, id, neighbour, expected, to }) => {
      expect(await statedStatuses(eli, id)).toEqual({
        resolved: [expected],
        provision: [expected],
        document: expected,
      });
      expect(await readEli(eli, "2008-06-01")).toMatchObject({
        id: neighbour,
        status: "historical",
      });
      expect(await readEli(eli)).toMatchObject({
        id,
        status: expected,
        versionValidTo: to,
        fulltext: `Text of ${eli}`,
      });
      expect((await listed()).find((item) => item.id === id)?.validity).toBe(
        expected === "current" ? "in-force" : "unknown",
      );
    },
  );

  test.each([
    ...claimDays.map((row) => ({
      ...row,
      check: "dated_wording",
      reason: undefined,
      sourceDocument: undefined,
    })),
    { eli: gapEli, date: "2010-01-01", reason: "before_first_wording" },
    { eli: gapEli, date: "2012-01-01", reason: "wording_gap" },
    { eli: gapEli, date: "2015-01-01", reason: "after_last_wording" },
    {
      eli: repealEli,
      date: "2013-01-01",
      reason: "after_last_wording",
      sourceDocument: repealId,
    },
    {
      eli: NEVER_ELI,
      date: "2013-01-01",
      reason: "no_stored_wording",
      sourceDocument: neverInForce,
    },
    {
      eli: CANARY_ELI,
      date: "2018-06-01",
      reason: "publisher_window_inconsistent",
    },
    {
      eli: BESIDE_WITHDRAWN_ELI,
      date: "2020-06-01",
      reason: "no_stored_wording",
    },
    { eli: "CZ/2010/484", date: "2013-01-01", reason: "unknown_document" },
    { eli: halfEli, date: "2013-12-31", check: "date_unchecked" },
    { eli: undatedEli, date: "1800-01-01", check: "date_unchecked" },
    {
      eli: PROMULGATED_ONLY_ELI,
      date: "2020-06-01",
      check: "original_wording",
    },
    { eli: gapEli, date: "2014-01-01", check: "dated_wording" },
  ])("$eli on $date", async (entry) => {
    const { eli, date } = entry;
    const http = await server.fetch(
      new Request(
        `http://localhost/v1/law/statutes/by-eli?eli=${encodeURIComponent(eli)}&asOf=${date}`,
      ),
    );
    const result = await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_statute",
    )({
      args: { eli, as_of: date },
      context: asTestRaw<AuthorizedMcpRequestContext>({ testDependencies }),
    });
    if (isMcpEgressPlan(result)) {
      panic("Expected a finished statute read");
    }
    const content = serializeToolResult(result).content.at(0);
    if (content?.type !== "text") {
      panic("Missing statute answer");
    }
    const tool: unknown = JSON.parse(content.text);
    if (entry.reason !== undefined) {
      const expected = {
        reason: entry.reason,
        basis: {
          read: "wordings",
          scope: eli,
          asOf: date,
          completeness:
            entry.reason === "publisher_window_inconsistent"
              ? "partial"
              : "unchecked",
          ...(eli === repealEli ? { previousEndExclusive: "2012-01-01" } : {}),
          ...(eli === gapEli && date === "2012-01-01"
            ? { previousEndExclusive: "2012-01-01", nextStart: "2014-01-01" }
            : {}),
          ...(entry.sourceDocument === undefined
            ? {}
            : { sourceDocument: entry.sourceDocument }),
        },
      };
      expect(http.status).toBe(404);
      expect(await http.json()).toMatchObject(expected);
      expect(tool).toMatchObject({
        error: { code: "not_found", legalAnswer: expected },
      });
    } else {
      expect(http.status).toBe(200);
      const label = {
        wordingCheck: entry.check,
        ...("expected" in entry ? { status: entry.expected } : {}),
      };
      expect(await http.json()).toMatchObject(label);
      expect(tool).toMatchObject({ statute: label });
      expect(v.parse(READ_STATUTE_PROJECTION, tool).statute).toMatchObject(
        label,
      );
    }
  });
});

test("one instant has a legal day per jurisdiction independent of the session zone", async () => {
  const instant = sql`timestamptz '2026-03-30 22:30:00+00'`;
  const result = await legislationDb(
    async (tx) =>
      await tx.execute(sql`
    select ${legalDayAt(sql`'CZE'`, instant)}::text as prague,
           ${legalDayAt(sql`'USA'`, instant)}::text as washington`),
  );
  expect(executedRows(result)).toEqual([
    { prague: "2026-03-31", washington: "2026-03-30" },
  ]);
});

describe("a stored row of a country without a legal day", () => {
  const ref = legislationVersionRef(legislationDocuments);
  const unlistedIds = unlistedRows.map(({ id }) => id);

  test.each(["dated", "undated"] as const)(
    "%s: has no day and no standing, and never takes another zone's",
    async (shape) => {
      const rows = await legislationDb(
        async (tx) =>
          await tx.execute(sql`
            select ${legalDayAt(ref.country)}::text as day,
                   ${inForceToday(ref)} as in_force,
                   ${legislationStatusToday(ref)} as status,
                   ${listValidity(legalDayAt(ref.country))} as validity
              from ${legislationDocuments}
             where ${legislationDocuments.id} = ${unlisted[shape].id}`),
      );
      expect(executedRows(rows)).toEqual([
        { day: null, in_force: false, status: "unknown", validity: "unknown" },
      ]);
    },
  );

  // No country filter beside the dates: what a plan that evaluates the dates
  // first sees.
  test.each(["dated", "undated"] as const)(
    "%s: is no wording in force where the country filter comes later",
    async (shape) => {
      const { eli } = unlisted[shape];
      expect(
        await legislationDb(
          async (tx) =>
            await resolveStoredWording(tx, {
              workConditions: [eq(legislationDocuments.eli, eli)],
              scope: eli,
              date: undefined,
            }),
        ),
      ).toMatchObject({ type: expect.not.stringContaining("expression") });
    },
  );

  test("sorts below every wording in force and is selected by none", async () => {
    const ordered = await legislationDb(
      async (tx) =>
        await tx
          .select({
            id: legislationDocuments.id,
            inForce: sql<boolean>`${inForceToday(ref)}`,
          })
          .from(legislationDocuments)
          .orderBy(desc(inForceToday(ref))),
    );
    expect(ordered.at(0)?.inForce).toBe(true);
    expect(
      ordered.filter(({ id }) => unlistedIds.some((other) => other === id)),
    ).toEqual([
      { id: expect.any(String), inForce: false },
      { id: expect.any(String), inForce: false },
    ]);
  });

  test("fails neither search, the read by ELI, the list nor the shelf", async () => {
    const searched = await searchLegislationHandler(
      { query: UNLISTED_TERM, limit: 20 },
      legislationDb,
      "unobserved",
      {
        loadSearchConfigs: async () => [
          {
            regconfig: "simple",
            useUnaccent: false,
            includeDefault: true,
            languages: [],
          },
        ],
      },
    );
    expect(searched).toMatchObject({ items: [] });
    for (const { eli } of unlistedRows) {
      expect(
        await resolveStatuteExpression({ eli }, legislationDb, "search"),
      ).toMatchObject({
        type: "unknown-work",
      });
    }
    const items = await listed();
    expect(items.length).toBeGreaterThan(0);
    for (const country of ["CZE", "DEU"]) {
      const shelf = await readLegislationShelf({ legislationDb, country });
      const shown = [
        ...items,
        ...shelf.recentlyInForce,
        ...shelf.enteringIntoForce,
      ].map(({ id }) => String(id));
      for (const id of unlistedIds) {
        expect(shown).not.toContain(String(id));
      }
    }
  });
});

test("an implicit date travels with the selected wording", async () => {
  expect(
    await resolveStatuteExpression(
      { eli: undatedEli },
      legislationDb,
      "search",
    ),
  ).toMatchObject({
    type: "expression",
    asOf: daysFromToday(0),
  });
});

test("two publishers cannot supply opposite edges of one gap", async () => {
  const resolved = await resolveStatuteExpression(
    { eli: splitEli, asOf: "2013-01-01" },
    legislationDb,
    "pages",
  );
  expect(resolved.type).toBe("uncovered-date");
  if (resolved.type === "uncovered-date") {
    expect(["before_first_wording", "after_last_wording"]).toContain(
      resolved.reason,
    );
    expect(resolved.basis.completeness).toBe("unchecked");
  }
});

test("the shelf never announces open wording with a cutoff", async () => {
  const { enteringIntoForce, recentlyInForce } = await readLegislationShelf({
    legislationDb,
    country: "CZE",
  });
  expect(
    [...enteringIntoForce, ...recentlyInForce].filter(({ id }) =>
      shelfClaims.includes(id),
    ),
  ).toEqual([]);
});

test.each(undatedClaims)(
  "an undated act is listed in force only before its limit ($eli)",
  async ({ eli, id, claimCutoff, inForce }) => {
    const status = inForce ? "current" : "unknown";
    expect(await readEli(eli)).toMatchObject({ id, status, claimCutoff });
    for (const validity of ["in-force", "unknown"] as const) {
      expect((await listed({ validity })).some((item) => item.id === id)).toBe(
        validity === (inForce ? "in-force" : "unknown"),
      );
    }
  },
);

test.each(claimDays)(
  "today governs status and the requested day governs validity for $eli",
  async ({ eli, id, to }) => {
    const works = [1, 2, 0, -1, -2].map((offset) => ({
      country: "CZE",
      eli,
      asOf: daysFromToday(offset),
    }));
    const { items } = await resolveStatutesHandler({ works }, legislationDb);
    const provisions = await readLegislationProvisionVersions({
      documentIds: [id],
      legislationDb,
      surface: "search",
    });
    const cutoff =
      seeds.find((seed) => seed.id === id)?.claimCutoff ??
      panic("Missing claim cutoff");
    for (const [index, work] of works.entries()) {
      const ended = to === null && work.asOf >= cutoff;
      const expected = {
        id,
        status:
          to === null && daysFromToday(0) >= cutoff ? "unknown" : "current",
        ...(to === null ? { claimCutoff: cutoff } : {}),
      };
      expect(await readEli(eli, work.asOf)).toMatchObject(expected);
      expect(items.at(index)?.statute).toMatchObject(expected);
      expect(provisions.at(0)).toMatchObject({
        id,
        documentStatus: expected.status,
        claimCutoff: cutoff,
      });
      expect(
        (await listed({ asOf: work.asOf })).find((item) => item.id === id),
      ).toMatchObject({
        ...expected,
        validity: ended ? "unknown" : "in-force",
      });
    }
  },
);
