import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawDecisions,
  caseLawSearchDocuments,
  caseLawSources,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { createSafeId } from "@/api/lib/branded-types";
import { createFtsConfigCache } from "@/api/lib/legal-search/fts-config";
import {
  PROVIDER_SEARCH_FACETS,
  providerSearchPlan,
} from "@/api/lib/legal-search/pg-fts-legal-provider";
import { decodeCursor, encodeCursor } from "@/api/lib/search/cursor";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { WITHHELD_DESCRIPTOR } from "@/api/tests/helpers/controlled-source-row";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const WORD = "zqxredistribution";

let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
});

afterEach(async () => {
  await client.close();
});

type StoredDecision = {
  source: ReturnType<typeof caseLawSourceRow>;
  country: string;
  language: string;
  court: string;
  caseNumber: string;
  text: string;
};

const storeDecision = async ({ source, text, ...decision }: StoredDecision) => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    ...decision,
    id,
    sourceId: source.id,
    decisionDate: "2020-01-01",
  });
  await db.insert(caseLawSearchDocuments).values({
    decisionId: id,
    searchableText: text,
    language: decision.language,
    regconfig: "simple",
    tsv: sql`to_tsvector('simple', ${text})`,
  });
};

const planFor = async ({
  cursor = null,
  limit,
}: {
  cursor?: string | null;
  limit: number;
}) =>
  providerSearchPlan({
    configs: await createFtsConfigCache(async () => [
      { language: "cs", regconfig: "simple", useUnaccent: false },
      { language: "sk", regconfig: "simple", useUnaccent: false },
    ]).loadFtsSearchConfigs(),
    courtWeights: courtWeightMapFromSeed(),
    parsedCursor: cursor === null ? null : decodeCursor(cursor),
    query: { limit, query: WORD },
  });

test("a decision whose source may not be shown is neither a hit nor counted in a facet", async () => {
  const shown = caseLawSourceRow();
  const withheld = caseLawSourceRow({
    adapterKey: "withheld",
    name: "Withheld source",
    descriptor: WITHHELD_DESCRIPTOR,
  });
  await db.insert(caseLawSources).values([shown, withheld]);
  // Told apart by every facet, so a count that leaks names its own value.
  await storeDecision({
    source: shown,
    country: "CZE",
    language: "cs",
    court: "Nejvyšší soud",
    caseNumber: "21 Cdo 1/2020",
    text: WORD,
  });
  await storeDecision({
    source: withheld,
    country: "SVK",
    language: "sk",
    court: "Ústavný súd SR",
    caseNumber: "II. ÚS 1/2020",
    text: WORD,
  });
  const plan = await planFor({ limit: 10 });
  const search = async () => {
    const hits = await db.execute(plan.hits);
    const facets: Record<string, unknown> = {};
    for (const facet of PROVIDER_SEARCH_FACETS) {
      facets[facet] = (await db.execute(plan.facets[facet])).rows
        .map(({ value, count }) => `${String(value)}: ${String(count)}`)
        .toSorted();
    }
    return {
      hits: hits.rows.map((row) => String(row["case_number"])).toSorted(),
      facets,
    };
  };

  expect(await search()).toEqual({
    hits: ["21 Cdo 1/2020"],
    facets: {
      court: ["Nejvyšší soud: 1"],
      country: ["CZE: 1"],
      language: ["cs: 1"],
    },
  });

  // The withheld decision matches the query: only its source kept it out.
  await db
    .update(caseLawSources)
    .set({ descriptor: null })
    .where(eq(caseLawSources.id, withheld.id));
  expect((await search()).hits).toEqual(["21 Cdo 1/2020", "II. ÚS 1/2020"]);
});

test("paging through the hits shows every decision once, equal scores included", async () => {
  const source = caseLawSourceRow();
  await db.insert(caseLawSources).values(source);
  const caseNumbers = [1, 2, 3, 4, 5].map((n) => `21 Cdo ${n}/2020`);
  for (const [index, caseNumber] of caseNumbers.entries()) {
    // The first ranks above the other four, which tie.
    await storeDecision({
      source,
      country: "CZE",
      language: "cs",
      court: "Nejvyšší soud",
      caseNumber,
      text: index === 0 ? `${WORD} ${WORD} ${WORD}` : WORD,
    });
  }

  const limit = 2;
  const pages: string[][] = [];
  let cursor: string | null = null;
  do {
    const { rows }: { rows: Record<string, unknown>[] } = await db.execute(
      (await planFor({ cursor, limit })).hits,
    );
    const page = rows.slice(0, limit);
    pages.push(page.map((row) => String(row["case_number"])));
    const last = page.at(-1);
    // The query reads one row past the page to say whether another follows.
    cursor =
      rows.length > limit && last !== undefined
        ? encodeCursor(Number(last["score"]), String(last["decision_id"]))
        : null;
  } while (cursor !== null && pages.length < caseNumbers.length);

  expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
  expect(pages[0]?.[0]).toBe("21 Cdo 1/2020");
  expect(pages.flat().toSorted()).toEqual(caseNumbers);
});
