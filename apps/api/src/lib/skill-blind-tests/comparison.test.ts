import { describe, expect, test } from "bun:test";

import type { SkillBlindTestPoint } from "@stll/api-contract/skill-blind-test";

import {
  labelAnswers,
  settleCauses,
  settleMatching,
  settlePoints,
} from "./comparison";

const OUTCOME =
  "Soud žalobu zamítl. Nárok je promlčen, neboť tříletá lhůta uplynula dne 4. března 2025.";
const WITH_SKILL =
  "Nárok je pravděpodobně promlčen; lhůta uplynula 4. března 2025. Doporučujeme smír.";
const WITHOUT_SKILL = "Žalobě bude zřejmě vyhověno.";

const POINT: SkillBlindTestPoint = {
  id: "p1",
  kind: "conclusion",
  text: "Nárok je promlčen.",
  quote: "Nárok je promlčen",
};
const OWN_POINT: SkillBlindTestPoint = {
  id: "p2",
  kind: "deadline",
  text: "Odvolání se podává do 15 dnů.",
  quote: null,
};

const answersFor = (random: number) =>
  labelAnswers(
    { withSkill: WITH_SKILL, withoutSkill: WITHOUT_SKILL },
    () => random,
  );

const reading = (
  answer: string,
  fields: Partial<{
    reading: "same" | "different" | "absent" | "unclear";
    outcomeQuote: string | null;
    answerQuote: string | null;
  }> = {},
) => ({
  answer,
  reading: "same" as const,
  outcomeQuote: "Nárok je promlčen",
  answerQuote: "Nárok je pravděpodobně promlčen",
  ...fields,
});

const settle = (
  answers: ReturnType<typeof answersFor>,
  points: SkillBlindTestPoint[],
  read: { id: string; answers: ReturnType<typeof reading>[] }[],
  extras: { answer: string; text: string; quote: string }[] = [],
) =>
  settleMatching({
    answers,
    matching: { points: read, extras },
    outcome: OUTCOME,
    points,
  });

test("a listed point whose quote the outcome does not contain is dropped", () => {
  expect(
    settlePoints(
      {
        points: [
          {
            kind: "conclusion",
            text: "Vymyšlený závěr",
            quote: "Soud vyhověl",
          },
          {
            kind: "conclusion",
            text: "Zamítnutí",
            quote: "soud  žalobu zamítl",
          },
        ],
      },
      OUTCOME,
    ),
  ).toEqual([
    {
      id: "p1",
      kind: "conclusion",
      text: "Zamítnutí",
      quote: "soud  žalobu zamítl",
    },
  ]);
});

describe("a verdict stands on quotes from both sides", () => {
  test("the label order never changes which answer a verdict is about", () => {
    for (const random of [0.1, 0.9]) {
      const answers = answersFor(random);
      const label = (name: "withSkill" | "withoutSkill") =>
        answers.find((answer) => answer.name === name)?.label ?? "";
      const [result] = settle(
        answers,
        [POINT],
        [
          {
            id: "p1",
            answers: [
              reading(label("withSkill")),
              reading(label("withoutSkill"), { reading: "absent" }),
            ],
          },
        ],
      ).results;
      expect(result).toMatchObject({
        withSkill: {
          verdict: "found",
          quote: "Nárok je pravděpodobně promlčen",
        },
        withoutSkill: { verdict: "missed", quote: null },
      });
    }
  });

  test.each([
    ["an answer quote the answer lacks", { answerQuote: "Nárok trvá" }],
    ["no answer quote", { answerQuote: null }],
    ["an outcome quote the outcome lacks", { outcomeQuote: "Nárok trvá" }],
    ["no outcome quote", { outcomeQuote: null }],
    ["an unclear reading", { reading: "unclear" as const }],
  ])("%s leaves the point undecided, not missed", (_, fields) => {
    const answers = answersFor(0);
    expect(
      settle(answers, [POINT], [{ id: "p1", answers: [reading("A", fields)] }])
        .results[0]?.withSkill,
    ).toEqual({ verdict: "undecided", quote: null });
  });

  test("the author's own point needs no quote from the outcome", () => {
    expect(
      settle(
        answersFor(0),
        [OWN_POINT],
        [{ id: "p2", answers: [reading("A", { outcomeQuote: null })] }],
      ).results[0]?.withSkill.verdict,
    ).toBe("found");
  });

  test("misses come first and a point the model skipped is undecided", () => {
    const { results } = settle(
      answersFor(0),
      [POINT, OWN_POINT, { ...POINT, id: "p3" }],
      [
        { id: "p1", answers: [reading("A")] },
        { id: "p3", answers: [reading("A", { reading: "absent" })] },
      ],
    );
    expect(
      results.map(({ point, withSkill }) => [point.id, withSkill.verdict]),
    ).toEqual([
      ["p3", "missed"],
      ["p2", "undecided"],
      ["p1", "found"],
    ]);
  });

  test("extras are the skill's own and quoted from its answer", () => {
    expect(
      settle(
        answersFor(0),
        [POINT],
        [],
        [
          { answer: "A", text: "Smír", quote: "Doporučujeme smír" },
          { answer: "A", text: "Náklady", quote: "Náklady hradí žalobce" },
          { answer: "B", text: "Výhra", quote: "Žalobě bude zřejmě vyhověno" },
        ],
      ).extras,
    ).toEqual([{ text: "Smír", quote: "Doporučujeme smír" }]);
  });
});

describe("why a point was missed", () => {
  const comparison = settle(
    answersFor(0),
    [POINT],
    [{ id: "p1", answers: [reading("A", { reading: "absent" })] }],
  );
  const FILE = {
    path: "references/promlceni.md",
    content: "Tříletá promlčecí lhůta běží od splatnosti.",
  };
  const cause = (
    fields: Partial<{
      skill: { path: string; quote: string } | null;
      fact: { needed: boolean; quote: string | null };
    }>,
    { complete = true, filesOpened = ["SKILL.md"] } = {},
  ) =>
    settleCauses({
      causes: {
        points: [
          {
            id: "p1",
            skill: null,
            fact: { needed: false, quote: null },
            ...fields,
          },
        ],
      },
      comparison,
      documents: ["Faktura byla splatná dne 4. března 2022."],
      filesOpened,
      skill: { files: [FILE], complete },
    }).results[0]?.cause;

  const inFile = { path: FILE.path, quote: "Tříletá promlčecí lhůta" };

  test("the read log tells a file never opened from one not applied", () => {
    expect(cause({ skill: inFile })?.type).toBe("file_not_opened");
    expect(
      cause({ skill: inFile }, { filesOpened: ["SKILL.md", FILE.path] }),
    ).toEqual({ type: "opened_not_applied", ...inFile });
  });

  test("not in the skill needs the whole skill read", () => {
    expect(cause({})?.type).toBe("not_in_skill");
    expect(cause({}, { complete: false })?.type).toBe("undecided");
  });

  test("a claimed place the file does not contain proves nothing", () => {
    expect(
      cause({ skill: { path: FILE.path, quote: "Dvouletá lhůta" } })?.type,
    ).toBe("undecided");
    expect(cause({ skill: { ...inFile, path: "jiny.md" } })?.type).toBe(
      "undecided",
    );
  });

  test("a needed fact the documents lack is the documents' gap", () => {
    expect(cause({ fact: { needed: true, quote: null } })?.type).toBe(
      "fact_not_in_documents",
    );
    expect(
      cause({
        fact: { needed: true, quote: "splatná dne 4. března 2022" },
        skill: inFile,
      })?.type,
    ).toBe("file_not_opened");
  });

  test("a point the other run found is not missing from the documents", () => {
    const foundWithoutSkill = settle(
      answersFor(0),
      [POINT],
      [{ id: "p1", answers: [reading("B")] }],
    );
    const [result] = foundWithoutSkill.results;
    const contradicted = {
      ...foundWithoutSkill,
      results: result
        ? [
            {
              ...result,
              withSkill: { verdict: "missed" as const, quote: null },
              withoutSkill: { verdict: "found" as const, quote: null },
            },
          ]
        : [],
    };
    expect(
      settleCauses({
        causes: {
          points: [
            { id: "p1", skill: null, fact: { needed: true, quote: null } },
          ],
        },
        comparison: contradicted,
        documents: [],
        filesOpened: [],
        skill: { files: [FILE], complete: true },
      }).results.map((settled) => settled.cause?.type),
    ).toEqual(["undecided"]);
  });

  test("a found point has no cause", () => {
    const found = settle(
      answersFor(0),
      [POINT],
      [{ id: "p1", answers: [reading("A")] }],
    );
    expect(
      settleCauses({
        causes: { points: [] },
        comparison: found,
        documents: [],
        filesOpened: [],
        skill: { files: [], complete: true },
      }),
    ).toEqual(found);
  });
});
