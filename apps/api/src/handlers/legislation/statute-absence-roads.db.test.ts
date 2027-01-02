import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";

import type { Block } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import {
  caseLawProvisionCitations,
  legislationDocuments,
} from "@/api/db/schema";
import { resolveCzechLaw } from "@/api/handlers/legal-resolve/law";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { withEuLegislation } from "@/api/tests/helpers/eu-legislation-capability";
import { createLegislationTestDb } from "@/api/tests/helpers/legislation-test-db";
import {
  actAst,
  EU_ACT,
  insertRoadActs,
  roadCaseLawDb,
  statuteRoads,
} from "@/api/tests/helpers/statute-roads";
import type { StatuteRoadName } from "@/api/tests/helpers/statute-roads";

/**
 * An act whose text is not whole cannot say what it does not contain. Every
 * road a statute leaves the server by is asked for an article the act does not
 * print, once of the whole act and once of the same act with most of it
 * missing: only the first answer may say that the article is not there.
 */

/** An article neither text prints. */
const NOT_PRINTED = "art_9";

const ROAD_ANSWER = {
  /** Asked for the article: absent from a whole act, never from the other. */
  PROVISION: "provision",
  /** The same, with the reason as a code whose reader holds the act's text. */
  PROVISION_CODE: "provision-code",
  /** Says what the act's text lacks, and nothing of what the act is without. */
  TEXT: "text",
  /** Names the act, its dates or a passage of it. */
  NAME: "name",
  /** Keeps a citation of it, or drops it as one the act does not hold. */
  CITATION: "citation",
  /**
   * Passes the article over in silence, where it should say that the text
   * cannot tell: accepted until a country with marks opens
   * (`statute-gap-exceptions.test.ts`).
   */
  ACCEPTED: "accepted",
} as const;

type RoadAnswer = (typeof ROAD_ANSWER)[keyof typeof ROAD_ANSWER];

/** What each road answers with; a new road has to say it here. */
const ANSWER_OF_ROAD = {
  search: ROAD_ANSWER.NAME,
  searchAnyCountry: ROAD_ANSWER.NAME,
  searchByName: ROAD_ANSWER.NAME,
  list: ROAD_ANSWER.NAME,
  facets: ROAD_ANSWER.NAME,
  shelf: ROAD_ANSWER.NAME,
  citationResolver: ROAD_ANSWER.NAME,
  chat: ROAD_ANSWER.TEXT,
  agentAnnotations: ROAD_ANSWER.TEXT,
  "MCP search_legislation": ROAD_ANSWER.NAME,
  "MCP read_statute": ROAD_ANSWER.TEXT,
  "MCP read_statute_provisions": ROAD_ANSWER.PROVISION,
  "MCP read_provision_history": ROAD_ANSWER.PROVISION,
  "MCP search": ROAD_ANSWER.NAME,
  "MCP fetch": ROAD_ANSWER.TEXT,
  "MCP preview_cited_provision": ROAD_ANSWER.PROVISION,
  "MCP read_case_law_decision_blocks": ROAD_ANSWER.NAME,
  byId: ROAD_ANSWER.TEXT,
  bySlug: ROAD_ANSWER.TEXT,
  byEli: ROAD_ANSWER.TEXT,
  byOtherAddress: ROAD_ANSWER.TEXT,
  comparison: ROAD_ANSWER.TEXT,
  versions: ROAD_ANSWER.NAME,
  provisionHistory: ROAD_ANSWER.PROVISION,
  provisionPreview: ROAD_ANSWER.PROVISION,
  citedProvisionsOfDecision: ROAD_ANSWER.TEXT,
  sitemapIndex: ROAD_ANSWER.NAME,
  sitemap: ROAD_ANSWER.NAME,
  citedActLink: ROAD_ANSWER.NAME,
  libraryReaderAddress: ROAD_ANSWER.NAME,
  memberRead: ROAD_ANSWER.TEXT,
  memberSearch: ROAD_ANSWER.NAME,
  matterLink: ROAD_ANSWER.PROVISION_CODE,
  libraryProvisions: ROAD_ANSWER.PROVISION_CODE,
  skillReview: ROAD_ANSWER.PROVISION,
  skillCitation: ROAD_ANSWER.CITATION,
  skillLawWatch: ROAD_ANSWER.ACCEPTED,
} as const satisfies Record<StatuteRoadName, RoadAnswer>;

const MOST_MISSING: Block = {
  id: "gap",
  anchorId: "gap",
  type: "paragraph",
  inlines: [textGapInline({ kind: "most-of-act" })],
  plainText: OBJECT_SIGN,
};

/** Ways an answer says that a provision is not in an act, or never changed. */
const ABSENCE =
  /"absent"|"not_found"|provision_not_found|unknown_section|carries no such|not found|"completeness":"complete"|repealed|"removed"|"added"|"unchanged"|no longer/u;
/** Ways an answer says that the act's text is not whole. */
const SIGN =
  /most-of-act|text missing from most of this act|Text of this act is missing|\uFFFC/u;

/**
 * Every answer without a text shares one envelope code, whatever it is for;
 * the message and the reason beside it say which.
 */
const withoutEnvelopeCode = (answer: string) =>
  answer.replaceAll(/"(?:code|status)":"not_found"/gu, "");

let opened: Awaited<ReturnType<typeof createLegislationTestDb>>;
let db: PgliteDatabase;
let legislationDb: LegislationReadDb;
let roads: ReturnType<typeof statuteRoads>;

beforeAll(async () => {
  opened = await createLegislationTestDb();
  ({ db, legislationDb } = opened);
  await insertRoadActs(db, [EU_ACT]);
  await db
    .update(caseLawProvisionCitations)
    .set({ anchor: NOT_PRINTED, section: 9 })
    .where(eq(caseLawProvisionCitations.anchor, EU_ACT.anchor));
  roads = statuteRoads({
    anchor: NOT_PRINTED,
    caseLawDb: roadCaseLawDb(db),
    legislationDb,
  });
});

afterAll(async () => {
  await opened.client.close();
});

const answers = async () =>
  await withEuLegislation("admitted", async () => {
    const said: Record<string, string> = {};
    for (const [name, { read }] of Object.entries(roads)) {
      said[name] = JSON.stringify(await read(), (_key, value: unknown) =>
        value instanceof Map || value instanceof Set ? [...value] : value,
      );
    }
    return said;
  });

/** The same act with most of its text missing, in every row that holds it. */
const loseMostOfTheAct = async () => {
  const ast = actAst(EU_ACT);
  await db
    .update(legislationDocuments)
    .set({
      documentAst: { ...ast, blocks: [MOST_MISSING, ...ast.blocks] },
      fulltext: `${OBJECT_SIGN}\n${EU_ACT.text}`,
    })
    .where(eq(legislationDocuments.sourceId, EU_ACT.sourceId));
};

const roadsWhere = (
  said: Record<string, string>,
  holds: (answer: string) => boolean,
) =>
  Object.entries(said)
    .filter(([, answer]) => holds(withoutEnvelopeCode(answer)))
    .map(([name]) => name)
    .toSorted();

const roadsAnswering = (...kinds: RoadAnswer[]) =>
  Object.entries(ANSWER_OF_ROAD)
    .filter(([, answer]) => kinds.includes(answer))
    .map(([name]) => name)
    .toSorted();

test("no road says that an article is not in an act whose text is not whole", async () => {
  expect(Object.keys(roads).toSorted()).toEqual(
    Object.keys(ANSWER_OF_ROAD).toSorted(),
  );

  const whole = await answers();
  expect(roadsWhere(whole, (answer) => ABSENCE.test(answer))).toEqual(
    roadsAnswering(ROAD_ANSWER.PROVISION, ROAD_ANSWER.PROVISION_CODE),
  );
  expect(roadsWhere(whole, (answer) => SIGN.test(answer))).toEqual([]);

  await loseMostOfTheAct();
  const lacking = await answers();
  expect(roadsWhere(lacking, (answer) => ABSENCE.test(answer))).toEqual([]);
  expect(roadsWhere(lacking, (answer) => SIGN.test(answer))).toEqual(
    roadsAnswering(ROAD_ANSWER.PROVISION, ROAD_ANSWER.TEXT),
  );
  for (const road of roadsAnswering(ROAD_ANSWER.CITATION)) {
    expect(whole[road], road).not.toContain(EU_ACT.id);
    expect(lacking[road], road).toContain(EU_ACT.id);
  }
  // What is accepted says the same of both acts: an answer that tells them
  // apart is no longer one.
  for (const road of roadsAnswering(ROAD_ANSWER.ACCEPTED)) {
    expect(lacking[road], road).toBe(whole[road] ?? "");
  }
});

test("the answer to a citation says so only of a whole act", async () => {
  const section = async (number: string, blocks: Block[]) => {
    await db.insert(legislationDocuments).values({
      sourceId: EU_ACT.sourceId,
      eli: `https://www.e-sbirka.cz/eli/cz/sb/2012/${number}`,
      title: `${number}/2012 Sb.`,
      slug: `${number}-2012-sb`,
      country: "CZE",
      language: "cs",
      versionValidFrom: "2021-01-01",
      fulltext: blocks.map(({ plainText }) => plainText).join("\n"),
      documentAst: {
        version: 1,
        source: { system: "test", documentId: "", webUrl: "", printUrl: "" },
        metadata: {
          caseNumber: null,
          ecli: null,
          court: null,
          decisionDate: null,
          decisionType: null,
          keywords: [],
          statutes: [],
        },
        blocks,
      },
    });
    return withoutEnvelopeCode(
      JSON.stringify(
        await resolveCzechLaw(
          { collection: "sb", year: "2012", number, section: "§ 9" },
          { legislationDb, today: () => "2026-01-01" },
        ),
      ),
    );
  };
  const printed: Block = {
    id: "par_1",
    anchorId: "par_1",
    type: "heading",
    level: 2,
    inlines: [{ type: "text", text: "§ 1" }],
    plainText: "§ 1",
  };
  expect(await section("84", [printed])).toMatch(ABSENCE);
  expect(await section("85", [MOST_MISSING, printed])).not.toMatch(ABSENCE);
});
