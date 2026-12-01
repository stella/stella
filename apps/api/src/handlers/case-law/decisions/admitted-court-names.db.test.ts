import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import {
  readAdmittedCourtNames,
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
 * folded population counts under the source policy, not from a walk of the
 * decisions. Where no court is held only by a withheld source, the two name
 * the same courts in the same order, so a filter reads exactly as before; a
 * court only a withheld source holds leaves the vocabulary, and a filter
 * naming it is dropped.
 */

/** Same budget as the schema push: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 240_000;

const COUNTRIES = ["SVK", "CZE"] as const;
/** Spellings a publisher prints: diacritics, case, a court and its chamber. */
const COURTS = [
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
let caseLawDb: CaseLawPublicReadDb;
let reseed: (rows: readonly DecisionRow[]) => Promise<void>;

type DecisionRow = {
  country: (typeof COUNTRIES)[number];
  court: string;
  source: (typeof SOURCES)[number];
  redacted: boolean;
};

// timeout: an embedded Postgres pushes the whole schema before the seed.
beforeAll(
  async () => {
    client = await createTestPglite();
    const db = drizzle({ client });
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
    reseed = async (rows) => {
      // Every row, through the delete triggers, so the counts fold back to zero.
      await db.delete(caseLawDecisions).where(isNotNull(caseLawDecisions.id));
      if (rows.length > 0) {
        await db.insert(caseLawDecisions).values(
          rows.map(({ country, court, source, redacted }, index) => ({
            caseNumber: `${String(index + 1)}/2020`,
            country,
            court,
            language: country === "CZE" ? "cs" : "sk",
            sourceId: source,
            ...(redacted
              ? { redactedAt: new Date("2026-01-01T00:00:00Z") }
              : {}),
          })),
        );
      }
      // The vocabulary reads folded counts, as the scheduler's fold leaves them.
      await db.execute(
        sql`SELECT * FROM public.fold_case_law_population_counts(2048)`,
      );
    };
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

afterAll(async () => {
  await client.close();
});

const admittedNames = async (country: string) =>
  await readAdmittedCourtNames({
    caseLawDb,
    country,
    excludedSourceIds: await caseLawDb(
      readNonRedistributableCaseLawSourceIdsQuery,
    ),
  });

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
          !other.redacted,
      ),
  );

const decisionRows = fc.array(
  fc.record({
    country: fc.constantFrom(...COUNTRIES),
    court: fc.constantFrom(...COURTS),
    source: fc.constantFrom(...SOURCES),
    redacted: fc.boolean(),
  }),
  { maxLength: 24 },
);

// timeout: every generated corpus is reseeded and folded on an embedded Postgres.
test(
  "without a withheld-only court, the counts name what the decisions walk names",
  async () => {
    await assertProperty(
      "without a withheld-only court, the counts name what the decisions walk names",
      fc.asyncProperty(decisionRows, async (generated) => {
        await reseed(withoutWithheldOnlyCourts(generated));
        for (const country of COUNTRIES) {
          // db-await-in-loop: two countries, each compared on its own.
          const walked = await readCourtNames({ caseLawDb, country });
          const admitted = await admittedNames(country);
          // Same courts, same order, and so the same catalog a filter reads,
          // spelling normalisation included.
          expect(admitted).toEqual(walked);
          expect(storedCourtCatalog(country, admitted)).toEqual(
            storedCourtCatalog(country, walked),
          );
        }
      }),
      { numRuns: 12 },
    );
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: one corpus is seeded and folded on an embedded Postgres.
test(
  "a court only a withheld source holds leaves the vocabulary, and a filter naming it is dropped",
  async () => {
    const withheldOnly = "Súd so zadržaným zdrojom";
    await reseed([
      {
        country: "SVK",
        court: "Najvyšší súd",
        source: openSourceId,
        redacted: false,
      },
      {
        country: "SVK",
        court: withheldOnly,
        source: withheldSourceId,
        redacted: false,
      },
    ]);
    const walked = await readCourtNames({ caseLawDb, country: "SVK" });
    const admitted = await admittedNames("SVK");
    expect(walked).toContain(withheldOnly);
    expect(admitted).toEqual(["Najvyšší súd"]);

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
