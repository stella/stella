import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import {
  readCountedCourtVocabulary,
  readCourtNames,
} from "@/api/handlers/case-law/decisions/shelf-courts";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { readNonRedistributableCaseLawSourceIdsQuery } from "@/api/lib/case-law/non-redistributable-sources";
import {
  readCourtFilter,
  storedCourtCatalog,
} from "@/api/mcp/case-law-court-filter";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * The court vocabulary a search_case_law court filter reads comes from the
 * live population counts under the source policy, not from a walk of the
 * decisions. On current counts, folded or with changes pending inside the
 * window, and where no court is held only by a withheld source, the two name
 * the same courts in the same order, so a filter reads exactly as before. A
 * court only a withheld source holds leaves the vocabulary, and a filter
 * naming it is dropped. While the seed is pending or the backlog is beyond
 * the window, the counts give no answer, and the filter is kept as sent.
 */

/** Same budget as the schema push: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 240_000;

const COUNTRIES = ["SVK", "CZE"] as const;
/** Spellings a publisher prints: diacritics, case, a court and its chamber. */
const COURTS = [
  // An empty name is no court, to either read.
  "",
  "Najvyšší súd",
  "Najvyšší súd Slovenskej republiky",
  "Krajský súd v Bratislave",
  "krajský súd v Bratislave",
  "Nejvyšší soud",
  "Nejvyšší správní soud",
  "Ústavní soud",
  "Okresní soud v Kladně",
] as const;

const openSourceId = createSafeId<"caseLawSource">();
const secondOpenSourceId = createSafeId<"caseLawSource">();
const withheldSourceId = createSafeId<"caseLawSource">();
const SOURCES = [openSourceId, secondOpenSourceId, withheldSourceId] as const;

let client: PGlite;
let db: ReturnType<typeof drizzle>;
let caseLawDb: CaseLawPublicReadDb;

type DecisionRow = {
  country: (typeof COUNTRIES)[number];
  court: string;
  source: (typeof SOURCES)[number];
  redacted: boolean;
  listingOnly: boolean;
};

/** The live view's pending window (`case_law_population_backlog_within_window`). */
const BACKLOG_WINDOW = 16_384;

// timeout: an embedded Postgres pushes the whole schema before the seed.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    const readDb = async <T>(
      fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ) =>
      await withPublicLawReaderRole(db, async (roleTx) => {
        // SAFETY: the role transaction supplies the select surface the read uses.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
        const tx = roleTx as unknown as CaseLawPublicReadTransaction;
        return await fn(tx);
      });
    // SAFETY: brand-only wrapper; the read never inspects the marker.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
    caseLawDb = readDb as unknown as CaseLawPublicReadDb;

    await db.insert(caseLawSources).values([
      caseLawSourceRow({ adapterKey: "open", id: openSourceId, name: "open" }),
      caseLawSourceRow({
        adapterKey: "second-open",
        id: secondOpenSourceId,
        name: "second open",
      }),
      caseLawSourceRow({
        adapterKey: "withheld",
        descriptor: {
          allowsDerivedAi: false,
          allowsRedistribution: false,
          attribution: null,
          license: "restricted",
        },
        id: withheldSourceId,
        name: "withheld",
      }),
    ]);
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

afterAll(async () => {
  await client.close();
});

/** Drain the pending changes as the scheduler's fold does. */
const fold = async () => {
  for (let batch = 0; batch < 64; batch += 1) {
    // db-await-in-loop: the fold owner drains its queue in bounded batches.
    const done = (
      await client.query<{ done: boolean }>(
        "SELECT done FROM public.fold_case_law_population_counts(2048)",
      )
    ).rows.at(0)?.done;
    if (done === true) {
      return;
    }
  }
  panic("The population fold did not drain");
};

/** Replace every decision; the changes stay pending until `fold`. */
const reseed = async (rows: readonly DecisionRow[]) => {
  // Every row, through the delete triggers, so the counts follow.
  await db.delete(caseLawDecisions).where(isNotNull(caseLawDecisions.id));
  if (rows.length > 0) {
    await db.insert(caseLawDecisions).values(
      rows.map(({ country, court, source, redacted, listingOnly }, index) => ({
        caseNumber: `${String(index + 1)}/2020`,
        country,
        court,
        language: country === "CZE" ? "cs" : "sk",
        sourceId: source,
        ...(redacted ? { redactedAt: new Date("2026-01-01T00:00:00Z") } : {}),
        metadata: listingOnly
          ? { _stellaPartialObservation: { isListingOnly: true } }
          : {},
      })),
    );
  }
};

/** Pending changes that touch no court: a year bucket of a source. */
const queueUnrelatedChanges = async (rows: number) => {
  await db.execute(sql`
    INSERT INTO case_law_population_deltas (kind, country, source_id, value, delta)
    SELECT 'year', 'SVK', ${openSourceId}::uuid, '1999', 1
    FROM generate_series(1, ${rows}::integer)
  `);
};

const vocabulary = async (country: string) =>
  await readCountedCourtVocabulary({
    caseLawDb,
    country,
    excludedSourceIds: await caseLawDb(
      readNonRedistributableCaseLawSourceIdsQuery,
    ),
  });

/** On current counts the vocabulary is the walk's, court by court and in order. */
const expectVocabularyIsTheWalk = async () => {
  for (const country of COUNTRIES) {
    // db-await-in-loop: two countries, each compared on its own.
    const walked = await readCourtNames({ caseLawDb, country });
    expect(await vocabulary(country)).toEqual({
      status: "current",
      courts: walked,
    });
  }
};

/** A withheld row only beside an open, published one for the same court. */
const withoutWithheldOnlyCourts = (rows: readonly DecisionRow[]) =>
  rows.filter(
    (row) =>
      row.source !== withheldSourceId ||
      rows.some(
        (other) =>
          other.country === row.country &&
          other.court === row.court &&
          other.source !== withheldSourceId &&
          !other.redacted &&
          !other.listingOnly,
      ),
  );

const decisionRows = fc.array(
  fc.record({
    country: fc.constantFrom(...COUNTRIES),
    court: fc.constantFrom(...COURTS),
    source: fc.constantFrom(...SOURCES),
    redacted: fc.boolean(),
    listingOnly: fc.boolean(),
  }),
  { maxLength: 24 },
);

// timeout: every generated corpus is reseeded, and folded or not, on an embedded Postgres.
test(
  "on current counts, folded or pending, the vocabulary is what the decisions walk names",
  async () => {
    await assertProperty(
      "on current counts, folded or pending, the vocabulary is what the decisions walk names",
      fc.asyncProperty(
        decisionRows,
        fc.boolean(),
        async (generated, folded) => {
          await reseed(withoutWithheldOnlyCourts(generated));
          // Unfolded, the changes sit in the queue inside the window: the live
          // counts read them, so the fold being behind changes nothing.
          if (folded) {
            await fold();
          }
          await expectVocabularyIsTheWalk();
        },
      ),
      { numRuns: 12 },
    );
    await fold();
  },
  DB_TEST_TIMEOUT_MS,
);

const SVK_COURTS: DecisionRow[] = [
  {
    country: "SVK",
    court: "Najvyšší súd",
    source: openSourceId,
    redacted: false,
    listingOnly: false,
  },
  {
    country: "SVK",
    court: "Krajský súd v Bratislave",
    source: secondOpenSourceId,
    redacted: false,
    listingOnly: false,
  },
];

// timeout: one corpus is seeded and folded on an embedded Postgres.
test(
  "while the seed is pending the counts give no answer, and once it completes they are the walk's",
  async () => {
    await reseed(SVK_COURTS);
    await fold();
    await db.execute(
      sql`UPDATE case_law_population_seed_state SET phase = 'scan' WHERE slot = 0`,
    );
    try {
      expect(await vocabulary("SVK")).toEqual({ status: "building" });
      // The walk still names both courts: a filter kept as sent is right.
      expect(await readCourtNames({ caseLawDb, country: "SVK" })).toHaveLength(
        2,
      );
    } finally {
      await db.execute(
        sql`UPDATE case_law_population_seed_state SET phase = 'complete' WHERE slot = 0`,
      );
    }
    await expectVocabularyIsTheWalk();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: a full pending window is queued and drained on an embedded Postgres.
test(
  "with the backlog beyond the window the counts give no answer, and once the fold catches up they are the walk's",
  async () => {
    await reseed(SVK_COURTS);
    await fold();
    // A new court's first decision waits behind a backlog past the window.
    await reseed([
      ...SVK_COURTS,
      {
        country: "SVK",
        court: "Okresný súd Bratislava I",
        source: openSourceId,
        redacted: false,
        listingOnly: false,
      },
    ]);
    await queueUnrelatedChanges(BACKLOG_WINDOW + 1);
    expect(await vocabulary("SVK")).toEqual({ status: "stale" });
    expect(await readCourtNames({ caseLawDb, country: "SVK" })).toContain(
      "Okresný súd Bratislava I",
    );
    await fold();
    await expectVocabularyIsTheWalk();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: one corpus is seeded and folded on an embedded Postgres.
test(
  "a court only a withheld source holds leaves the vocabulary, and a filter naming it is dropped",
  async () => {
    const withheldOnly = "Súd so zadržaným zdrojom";
    await reseed([
      ...SVK_COURTS,
      {
        country: "SVK",
        court: withheldOnly,
        source: withheldSourceId,
        redacted: false,
        listingOnly: false,
      },
    ]);
    await fold();
    const walked = await readCourtNames({ caseLawDb, country: "SVK" });
    const counted = await vocabulary("SVK");
    expect(walked).toContain(withheldOnly);
    expect(counted).toEqual({
      status: "current",
      courts: walked.filter((court) => court !== withheldOnly),
    });
    const admitted = counted.status === "current" ? counted.courts : [];
    const reading = readCourtFilter({
      court: withheldOnly,
      catalog: storedCourtCatalog("SVK", admitted),
    });
    expect(reading.type).toBe("dropped");
    expect(reading.type === "dropped" ? reading.warning.code : undefined).toBe(
      "filter_dropped",
    );
    // The walk would have read it as a court.
    expect(
      readCourtFilter({
        court: withheldOnly,
        catalog: storedCourtCatalog("SVK", walked),
      }).type,
    ).not.toBe("dropped");
  },
  DB_TEST_TIMEOUT_MS,
);
