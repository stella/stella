import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { legislationWorkNames } from "@/api/db/schema";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import {
  legislationNameMatchKey,
  readNamedLegislationWorks,
} from "@/api/lib/legal-search/legislation-work-names";
import {
  insertClosedStatutes,
  SHARED_CITATION_KEY,
} from "@/api/tests/helpers/closed-statutes";
import { withEuLegislation } from "@/api/tests/helpers/eu-legislation-capability";
import { SIMPLE_SEARCH_DEPENDENCIES } from "@/api/tests/helpers/legislation-mcp-context";
import { createLegislationTestDb } from "@/api/tests/helpers/legislation-test-db";
import {
  insertRoadActs,
  OPEN_ACT,
  roadCaseLawDb,
  SHARED_NAME,
  SLOVAK_ACT,
  statuteRoads,
} from "@/api/tests/helpers/statute-roads";

/**
 * A closed statute is not only kept out of an answer, it takes no place in
 * one: a read that cuts, ranks, groups or counts before it asks whether a
 * statute may be shown loses open ones once closed ones fill its limit.
 */

/** More than the widest limit a lookup by name reads up to, 500 versions. */
const MORE_THAN_A_LIMIT = 600;

const OPEN_ACTS = { czech: OPEN_ACT, slovak: SLOVAK_ACT } as const;

let opened: Awaited<ReturnType<typeof createLegislationTestDb>>;

// timeout: an embedded database pushes the whole schema.
beforeAll(async () => {
  opened = await createLegislationTestDb();
  await insertRoadActs(opened.db, [OPEN_ACT, SLOVAK_ACT]);
  for (const { country, id } of [OPEN_ACT, SLOVAK_ACT]) {
    // Another title cites the act by number and names it beside the number.
    await opened.db.insert(legislationWorkNames).values([
      {
        documentId: id,
        country,
        derivedName: SHARED_CITATION_KEY,
        derivation: "derived_title_citation",
        matchKey: SHARED_CITATION_KEY,
      },
      {
        documentId: id,
        country,
        derivedName: SHARED_NAME,
        derivation: "derived_from_citation",
        citedKey: SHARED_CITATION_KEY,
        matchKey: legislationNameMatchKey(SHARED_NAME),
      },
    ]);
  }
}, 120_000);

afterAll(async () => {
  await opened.client.close();
});

const search = async (query: string, jurisdiction?: string) =>
  await searchLegislationHandler(
    {
      query,
      limit: 10,
      ...(jurisdiction === undefined ? {} : { jurisdiction }),
    },
    opened.legislationDb,
    "unobserved",
    SIMPLE_SEARCH_DEPENDENCIES,
  );

const namedWorks = async (query: string) =>
  await opened.legislationDb(
    async (tx) => await readNamedLegislationWorks(tx, { query }),
  );

/** What a statute's roads answer, and the searches that name it outright. */
const answersFor = async (act: (typeof OPEN_ACTS)[keyof typeof OPEN_ACTS]) => {
  const reads = {
    ...statuteRoads({
      act,
      caseLawDb: roadCaseLawDb(opened.db),
      legislationDb: opened.legislationDb,
    }),
    searchByNumber: {
      holds: act.eli,
      read: async () => await search(act.number, act.country),
    },
    searchByNumberInAnyCountry: {
      holds: act.eli,
      read: async () => await search(act.number),
    },
    searchByNameInItsCountry: {
      holds: act.eli,
      read: async () => await search(SHARED_NAME, act.country),
    },
    namedWorks: {
      holds: act.eli,
      read: async () => await namedWorks(SHARED_NAME),
    },
    numberedWorks: {
      holds: act.eli,
      read: async () => await namedWorks(act.number),
    },
  };
  const answers: Record<string, string> = {};
  const silent: string[] = [];
  for (const [name, { holds, read }] of Object.entries(reads)) {
    const answer = JSON.stringify(await read(), (_key, value: unknown) =>
      value instanceof Map || value instanceof Set ? [...value] : value,
    );
    answers[name] = answer;
    if (!answer.includes(holds)) {
      silent.push(name);
    }
  }
  return { answers, silent };
};

const answersForBoth = async () =>
  await withEuLegislation("pending_public", async () => ({
    czech: await answersFor(OPEN_ACTS.czech),
    slovak: await answersFor(OPEN_ACTS.slovak),
  }));

describe("more closed statutes than a limit reads", () => {
  // timeout: every road is asked eight times.
  test("change no answer about an open one", async () => {
    const before = await answersForBoth();
    expect(before.czech.silent).toEqual([]);
    // The decision and the lists of cited acts name the Czech act alone.
    expect(before.slovak.silent.toSorted()).toEqual([
      "MCP read_case_law_decision_blocks",
      "citationResolver",
      "citedActLink",
    ]);

    for (const closedBy of [
      "country",
      "czechSource",
      "slovakSource",
    ] as const) {
      await insertClosedStatutes(opened.db, {
        closedBy,
        count: MORE_THAN_A_LIMIT,
      });
      expect(await answersForBoth(), closedBy).toEqual(before);
    }
  }, 120_000);
});
