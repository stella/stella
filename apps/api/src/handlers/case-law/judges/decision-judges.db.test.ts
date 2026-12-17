/**
 * The judges a decision names, against the real schema.
 *
 * Four things only the database decides are exercised here: which name finds
 * a roster row, which roster row a declined name is, that a replacement leaves
 * nothing of the previous write behind, and that a roster import links the
 * names that were waiting for it.
 */

import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { asc, eq, getColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_JUDGE_ROLE } from "@stll/case-law-ingestion-core/judges-consts";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawJudges,
  caseLawSources,
} from "@/api/db/schema";
import {
  printedDecisionJudgesForStorage,
  relinkUnmatchedDecisionJudgesPage,
  replaceDecisionJudges,
  replaceJudgesOfDecisions,
} from "@/api/handlers/case-law/judges/decision-judges";
import type { RelinkUnmatchedDecisionJudgesPage } from "@/api/handlers/case-law/judges/decision-judges";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/** Same budget as the schema push: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 120_000;

const COUNTRY = "CZE";
const COURT = "Ústavní soud";
const OTHER_COURT = "Nejvyšší soud";

const sourceId = createSafeId<"caseLawSource">();
const decisionId = createSafeId<"caseLawDecision">();
const otherCourtDecisionId = createSafeId<"caseLawDecision">();
const benchDecisionId = createSafeId<"caseLawDecision">();

const RAPPORTEUR = "JUDr. Vojtěch Šimáček";
const DISSENTING = "Mgr. Ludmila Nováková";
const LATE_ARRIVAL = "Radomír Čapek";

let client: PGlite;
let db: ReturnType<typeof drizzle>;

/** Run one write in its own transaction, as its production caller does. */
const inTx =
  <TInput, TResult>(
    write: (tx: Transaction, input: TInput) => Promise<TResult>,
  ) =>
  async (input: TInput): Promise<TResult> =>
    await transactionScopedDb(db)(async (tx) => await write(tx, input));

/** One relink page; no other writer runs here, so none is held. */
const relinkPage = async (
  options: Parameters<typeof relinkUnmatchedDecisionJudgesPage>[1],
): Promise<RelinkUnmatchedDecisionJudgesPage> => {
  const page = await inTx(relinkUnmatchedDecisionJudgesPage)(options);
  return page.isOk() ? page.value : panic(page.error.message);
};

const insertJudge = async (
  fullName: string,
  court: string = COURT,
): Promise<SafeId<"caseLawJudge">> => {
  const id = createSafeId<"caseLawJudge">();
  await db.insert(caseLawJudges).values({
    id,
    country: COUNTRY,
    court,
    fullName,
    nameKey: judgeNameKey(fullName),
  });
  return id;
};

const storedJudges = async (decision: SafeId<"caseLawDecision">) =>
  await db
    .select({
      role: caseLawDecisionJudges.role,
      name: caseLawDecisionJudges.nameAsPrinted,
      nameKey: caseLawDecisionJudges.nameKey,
      judgeId: caseLawDecisionJudges.judgeId,
      position: caseLawDecisionJudges.position,
    })
    .from(caseLawDecisionJudges)
    .where(eq(caseLawDecisionJudges.decisionId, decision))
    .orderBy(
      asc(caseLawDecisionJudges.role),
      asc(caseLawDecisionJudges.position),
    );

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });

  await db.insert(caseLawSources).values(caseLawSourceRow({ id: sourceId }));
  await db.insert(caseLawDecisions).values([
    {
      id: decisionId,
      sourceId,
      caseNumber: "II. ÚS 1/2026",
      court: COURT,
      country: COUNTRY,
      language: "cs",
      languageGroupKey: "judges-decision",
    },
    {
      id: benchDecisionId,
      sourceId,
      caseNumber: "III. ÚS 290/26",
      court: COURT,
      country: COUNTRY,
      language: "cs",
      languageGroupKey: "judges-bench",
    },
    {
      id: otherCourtDecisionId,
      sourceId,
      caseNumber: "30 Cdo 1/2026",
      court: OTHER_COURT,
      country: COUNTRY,
      language: "cs",
      languageGroupKey: "judges-other-court",
    },
  ]);
}, DB_TEST_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

test(
  "stores a matched name against the roster and an unmatched one without it",
  async () => {
    const rapporteurId = await insertJudge(RAPPORTEUR);

    await inTx(replaceDecisionJudges)({
      decisionId,
      judges: [
        { role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: RAPPORTEUR },
        { role: DECISION_JUDGE_ROLE.DISSENTING, nameAsPrinted: DISSENTING },
      ],
    });

    expect(await storedJudges(decisionId)).toEqual([
      {
        role: DECISION_JUDGE_ROLE.DISSENTING,
        name: DISSENTING,
        nameKey: judgeNameKey(DISSENTING),
        judgeId: null,
        position: 0,
      },
      {
        role: DECISION_JUDGE_ROLE.RAPPORTEUR,
        name: RAPPORTEUR,
        nameKey: judgeNameKey(RAPPORTEUR),
        judgeId: rapporteurId,
        position: 0,
      },
    ]);
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "a second write replaces the decision's judges rather than adding to them",
  async () => {
    await inTx(replaceDecisionJudges)({
      decisionId,
      judges: [
        { role: DECISION_JUDGE_ROLE.DISSENTING, nameAsPrinted: DISSENTING },
        { role: DECISION_JUDGE_ROLE.DISSENTING, nameAsPrinted: LATE_ARRIVAL },
        // The same name twice in one role is one row: the second mention
        // states nothing the first did not.
        { role: DECISION_JUDGE_ROLE.DISSENTING, nameAsPrinted: DISSENTING },
      ],
    });

    expect(await storedJudges(decisionId)).toEqual([
      {
        role: DECISION_JUDGE_ROLE.DISSENTING,
        name: DISSENTING,
        nameKey: judgeNameKey(DISSENTING),
        judgeId: null,
        position: 0,
      },
      {
        role: DECISION_JUDGE_ROLE.DISSENTING,
        name: LATE_ARRIVAL,
        nameKey: judgeNameKey(LATE_ARRIVAL),
        judgeId: null,
        position: 1,
      },
    ]);
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "a roster import links the names that were waiting for it, and only its own court's",
  async () => {
    await inTx(replaceDecisionJudges)({
      decisionId,
      judges: [
        { role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: LATE_ARRIVAL },
      ],
    });
    await inTx(replaceDecisionJudges)({
      decisionId: otherCourtDecisionId,
      judges: [
        { role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: LATE_ARRIVAL },
      ],
    });

    // The name reaches the roster only now, and a judge of another court
    // happens to be spelled the same.
    const lateId = await insertJudge(LATE_ARRIVAL);
    await insertJudge(LATE_ARRIVAL, OTHER_COURT);

    expect(
      await relinkPage({
        country: COUNTRY,
        court: COURT,
        after: null,
        size: 10,
      }),
    ).toEqual({ linked: 1, cursor: decisionId, done: true });

    expect((await storedJudges(decisionId)).at(0)?.judgeId).toBe(lateId);
    expect(
      (await storedJudges(otherCourtDecisionId)).at(0)?.judgeId,
    ).toBeNull();

    // Nothing is left to link, so a second walk covers nothing and keeps the
    // cursor it was given.
    expect(
      await relinkPage({
        country: COUNTRY,
        court: COURT,
        after: null,
        size: 10,
      }),
    ).toEqual({ linked: 0, cursor: null, done: true });
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "the relink walks a court's decisions page by page and links each one once",
  async () => {
    const PAGED = "Kateřina Ronovská";
    const pagedIds = [
      createSafeId<"caseLawDecision">(),
      createSafeId<"caseLawDecision">(),
      createSafeId<"caseLawDecision">(),
    ].toSorted();
    await db.insert(caseLawDecisions).values(
      pagedIds.map((id, index) => ({
        id,
        sourceId,
        caseNumber: `IV. ÚS ${index + 10}/2026`,
        court: COURT,
        country: COUNTRY,
        language: "cs",
        languageGroupKey: `judges-paged-${index}`,
      })),
    );
    for (const id of pagedIds) {
      await inTx(replaceDecisionJudges)({
        decisionId: id,
        judges: [
          { role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: PAGED },
          { role: DECISION_JUDGE_ROLE.DISSENTING, nameAsPrinted: PAGED },
        ],
      });
    }
    const pagedJudgeId = await insertJudge(PAGED);

    // A page of one decision still settles both of that decision's rows, so
    // the cursor never leaves half a decision behind it.
    const pages: RelinkUnmatchedDecisionJudgesPage[] = [];
    let after: SafeId<"caseLawDecision"> | null = null;
    while (true) {
      const page = await relinkPage({
        country: COUNTRY,
        court: COURT,
        after,
        size: 1,
      });
      pages.push(page);
      if (page.done) {
        break;
      }
      after = page.cursor;
    }

    expect(pages).toEqual([
      ...pagedIds.map((id) => ({ linked: 2, cursor: id, done: false })),
      { linked: 0, cursor: pagedIds.at(-1) ?? null, done: true },
    ]);
    for (const id of pagedIds) {
      expect((await storedJudges(id)).map(({ judgeId }) => judgeId)).toEqual([
        pagedJudgeId,
        pagedJudgeId,
      ]);
    }
  },
  DB_TEST_TIMEOUT_MS,
);

test("a declined bench is stored under the roster's names, and a name it cannot place is left out", async () => {
  const svatonId = await insertJudge("Jan Svatoň");
  const hulmakId = await insertJudge("Milan Hulmák");
  const zemanovaId = await insertJudge("Daniela Zemanová");
  // Two rows a declined "Jana Zemana" could be: neither is chosen.
  await insertJudge("Jan Zeman");
  await insertJudge("Jana Zemanová");

  await inTx(replaceDecisionJudges)({
    decisionId: benchDecisionId,
    judges: [
      // The opening sentence: "z předsedy Jana Svatoně (soudce
      // zpravodaje), soudce Milana Hulmáka a soudkyně Daniely Zemanové".
      {
        role: DECISION_JUDGE_ROLE.PRESIDING,
        czechDeclinedName: "Jana Svatoně",
      },
      {
        role: DECISION_JUDGE_ROLE.RAPPORTEUR,
        czechDeclinedName: "Jana Svatoně",
      },
      {
        role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
        czechDeclinedName: "Milana Hulmáka",
      },
      {
        role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
        czechDeclinedName: "Daniely Zemanové",
      },
      {
        role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
        czechDeclinedName: "Petra Nováka",
      },
      {
        role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
        czechDeclinedName: "Jana Zemana",
      },
      // The record card, surname first, after the sentence as the adapter
      // orders them.
      { role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: "Svatoň Jan" },
    ],
  });

  expect(await storedJudges(benchDecisionId)).toEqual([
    {
      role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
      name: "Milan Hulmák",
      nameKey: judgeNameKey("Milan Hulmák"),
      judgeId: hulmakId,
      position: 0,
    },
    {
      role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
      name: "Daniela Zemanová",
      nameKey: judgeNameKey("Daniela Zemanová"),
      judgeId: zemanovaId,
      position: 1,
    },
    {
      role: DECISION_JUDGE_ROLE.PRESIDING,
      name: "Jan Svatoň",
      nameKey: judgeNameKey("Jan Svatoň"),
      judgeId: svatonId,
      position: 0,
    },
    // The card and the sentence name one rapporteur, so one row, under
    // the name the sentence resolved to.
    {
      role: DECISION_JUDGE_ROLE.RAPPORTEUR,
      name: "Jan Svatoň",
      nameKey: judgeNameKey("Jan Svatoň"),
      judgeId: svatonId,
      position: 0,
    },
  ]);
});

test("declined names written together are each resolved against their own court's roster", async () => {
  // Both courts hold a judge of this name; only the first holds the second name.
  const shared = "Alois Chytil";
  const atFirst = await insertJudge(shared);
  const atOther = await insertJudge(shared, OTHER_COURT);
  const onlyAtFirst = await insertJudge("Karel Vomáčka");
  const judges = ["Aloise Chytila", "Karla Vomáčky"].map(
    (czechDeclinedName) => ({
      role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
      czechDeclinedName,
    }),
  );

  await inTx(replaceJudgesOfDecisions)([
    { decisionId: benchDecisionId, judges },
    { decisionId: otherCourtDecisionId, judges },
  ]);

  const linked = async (decision: SafeId<"caseLawDecision">) =>
    (await storedJudges(decision)).map(({ judgeId }) => judgeId);
  expect(await linked(benchDecisionId)).toEqual([atFirst, onlyAtFirst]);
  expect(await linked(otherCourtDecisionId)).toEqual([atOther]);
});

test("a name cut inside a character is stored with the replacement character", async () => {
  // Half of a surrogate pair, as a cut by UTF-16 units leaves it.
  const cut = "Hulmák Milan \u{10400}".slice(0, -1);
  await inTx(replaceDecisionJudges)({
    decisionId: benchDecisionId,
    judges: [{ role: DECISION_JUDGE_ROLE.PANEL_MEMBER, nameAsPrinted: cut }],
  });
  expect((await storedJudges(benchDecisionId)).map(({ name }) => name)).toEqual(
    ["Hulmák Milan �"],
  );
});

test("text no name column can hold is left out, and the names beside it are stored", async () => {
  const columns = getColumns(caseLawDecisionJudges);
  const width =
    Math.min(columns.nameAsPrinted.length ?? 0, columns.nameKey.length ?? 0) ||
    panic("Judge name columns state no width");
  // Each character is two UTF-16 units: the width counts characters.
  const longest = "\u{10400}".repeat(width);
  const judge = (nameAsPrinted: string) => ({
    role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
    nameAsPrinted,
  });
  // The printed text fits, but its key decomposes each syllable and does not.
  const expanding = "\uAC00".repeat(width);
  expect(Array.from(judgeNameKey(expanding)).length).toBeGreaterThan(width);
  const judges = [
    judge("x".repeat(width + 1)),
    judge("Milan Hulmák"),
    judge(`${longest}x`),
    judge(expanding),
    judge(longest),
  ];

  const reports: Record<string, unknown>[] = [];
  setLogSinkForTesting(({ message, attributes }) => {
    if (message === "case_law.judge_unstorable") {
      reports.push({ ...attributes });
    }
  });
  try {
    await inTx(replaceDecisionJudges)({ decisionId: benchDecisionId, judges });
  } finally {
    resetLogSinkForTesting();
  }
  // The report states sizes, never the text.
  expect(reports).toEqual(
    [
      { characters: width + 1, keyCharacters: width + 1 },
      { characters: width + 1, keyCharacters: width + 1 },
      { characters: width, keyCharacters: width * 2 },
    ].map((sizes) => ({
      country: COUNTRY,
      court: COURT,
      decisionId: benchDecisionId,
      role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
      ...sizes,
    })),
  );

  const stored = await storedJudges(benchDecisionId);
  expect(stored.map(({ name, position }) => ({ name, position }))).toEqual([
    { name: "Milan Hulmák", position: 0 },
    { name: longest, position: 1 },
  ]);
  // A refresh compares against this list, so it must state what was stored.
  expect(
    printedDecisionJudgesForStorage(benchDecisionId, judges)?.map(
      ({ nameAsPrinted }) => nameAsPrinted,
    ),
  ).toEqual(stored.map(({ name }) => name));

  await inTx(replaceDecisionJudges)({
    decisionId: benchDecisionId,
    judges: [judge("x".repeat(width + 1))],
  });
  expect(await storedJudges(benchDecisionId)).toEqual([]);
});
