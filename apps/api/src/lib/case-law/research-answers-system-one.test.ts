import { describe, expect, test } from "bun:test";

import { CASE_LAW_RESEARCH_ANSWER_TYPES } from "@stll/api-contract";
import type { CaseLawResearchAnswerType } from "@stll/api-contract";

import type {
  CaseLawResearchColumnContent,
  ResearchQuestion,
} from "@/api/lib/case-law/research-answers";
import {
  exceedsSystemOneSourceBudget,
  resolveSystemOneOutcomes,
  splitSystemOneQuestions,
  systemOneSourcesFromPassages,
} from "@/api/lib/case-law/research-answers-system-one";
import type { AnswerOutcome } from "@/api/lib/workflow/decisions/answer-questions";
import {
  decodeSystemOneAnswers,
  planSystemOneAnswers,
  SYSTEM_ONE_SOURCE_BUDGET_CHARS,
} from "@/api/lib/workflow/decisions/answer-questions";
import { decideMany } from "@/api/lib/workflow/decisions/decide";

const outcome = {
  completedAt: "2026-09-17T10:00:00.000Z",
  model: "jev-1.13",
  revision: "synthetic-revision",
};

const run = { ...outcome, retrieved: false };

const excerptByAnchor = new Map([
  ["b1", "Soud rozhodl, že smlouva je kupní smlouvou."],
]);
// The court numbered block `b1` as its paragraph 12.
const courtParagraphNumbers = new Map([["b1", 12]]);

const columns = {
  type: {
    columnId: "col-type",
    question: "What kind of contract is this?",
    content: {
      version: 1,
      type: "single-select",
      options: [
        { value: "Purchase agreement", color: "gray" },
        { value: "Lease", color: "gray" },
      ],
      fallback: null,
    },
  },
  amount: {
    columnId: "col-amount",
    question: "What is the amount in dispute?",
    content: { version: 1, type: "int" },
  },
  summary: {
    columnId: "col-summary",
    question: "Summarize the holding.",
    content: { version: 1, type: "text" },
  },
} satisfies Record<string, ResearchQuestion>;

const askedFor = (question: ResearchQuestion) => {
  const { asked } = splitSystemOneQuestions([question]);
  return asked;
};

type AnsweredOutcome = Extract<AnswerOutcome, { state: "answered" }>;

const answered = (
  answer: AnsweredOutcome["answer"],
  overrides: Partial<AnsweredOutcome> = {},
): AnswerOutcome => ({
  state: "answered",
  source: "decision-model",
  model: "jev-1.13",
  answer,
  probability: 0.9,
  confidence: 0.9,
  sourceId: "b1",
  rationale: "Jev chose it.",
  ...overrides,
});

describe("splitSystemOneQuestions", () => {
  test("closed kinds are asked, text stays generative", () => {
    const { asked, generative } = splitSystemOneQuestions([
      columns.type,
      columns.amount,
      columns.summary,
    ]);
    expect(asked.map((question) => question.id)).toEqual([
      "col-type",
      "col-amount",
    ]);
    expect(asked.at(0)?.question).toBe(columns.type.question);
    expect(generative).toEqual([columns.summary]);
  });
});

describe("systemOneSourcesFromPassages", () => {
  test("passages are handed over as sources under the state budget", () => {
    const passages = [
      { anchorId: "b1", excerpt: " first " },
      { anchorId: "b2", excerpt: "second" },
    ];
    expect(exceedsSystemOneSourceBudget(passages)).toBe(false);
    expect(systemOneSourcesFromPassages(passages)).toEqual([
      { id: "b1", text: "first" },
      { id: "b2", text: "second" },
    ]);
  });

  test("a text over the budget is cut to it, in the order given", () => {
    const passages = [
      { anchorId: "b1", excerpt: "a".repeat(SYSTEM_ONE_SOURCE_BUDGET_CHARS) },
      { anchorId: "b2", excerpt: "b".repeat(100) },
    ];
    expect(exceedsSystemOneSourceBudget(passages)).toBe(true);
    const sources = systemOneSourcesFromPassages(passages);
    expect(sources.map((source) => source.id)).toEqual(["b1"]);
    expect(sources.at(0)?.text.length).toBe(SYSTEM_ONE_SOURCE_BUDGET_CHARS);
  });
});

describe("resolveSystemOneOutcomes", () => {
  test("an answer cites the source the model placed it in", () => {
    const resolved = resolveSystemOneOutcomes({
      questions: askedFor(columns.type),
      outcomes: new Map([["col-type", answered("Purchase agreement")]]),
      excerptByAnchor,
      courtParagraphNumbers,
      run,
    });
    expect(resolved.fallbackColumnIds).toEqual([]);
    const settled = resolved.settled.at(0);
    expect(settled?.columnId).toBe("col-type");
    if (settled?.outcome.state !== "answered") {
      throw new Error("expected an answered cell");
    }
    expect(settled.outcome.answer).toEqual({
      version: 1,
      type: "single-select",
      value: "Purchase agreement",
    });
    expect(settled.outcome.run).toMatchObject({
      version: 2,
      revision: "synthetic-revision",
      model: "jev-1.13",
      retrieved: false,
      rationale: "Jev chose it.",
    });
    expect(settled.outcome.run.justification).toEqual({
      version: 1,
      blocks: [
        {
          kind: "decision-passage",
          anchorId: "b1",
          courtParagraphNumber: 12,
          excerpt: "Soud rozhodl, že smlouva je kupní smlouvou.",
        },
      ],
    });
  });

  test("an answer with no source named carries no justification block", () => {
    const resolved = resolveSystemOneOutcomes({
      questions: askedFor(columns.type),
      outcomes: new Map([
        ["col-type", answered("Purchase agreement", { sourceId: null })],
      ]),
      excerptByAnchor,
      courtParagraphNumbers,
      run,
    });
    const settled = resolved.settled.at(0);
    if (settled?.outcome.state !== "answered") {
      throw new Error("expected an answered cell");
    }
    expect(settled.outcome.run.justification.blocks).toEqual([]);
  });

  test("an unresolved question is terminal after shared generation", () => {
    const resolved = resolveSystemOneOutcomes({
      questions: askedFor(columns.type),
      outcomes: new Map<string, AnswerOutcome>([
        [
          "col-type",
          {
            state: "undecided",
            reason: "failed",
            failureReason: "model_output_invalid",
            source: "generative",
            model: null,
          },
        ],
      ]),
      excerptByAnchor,
      courtParagraphNumbers,
      run,
    });
    expect(resolved.settled).toEqual([
      {
        columnId: "col-type",
        outcome: { state: "failed", failureReason: "model_error" },
      },
    ]);
    expect(resolved.fallbackColumnIds).toEqual([]);
  });

  test("a generative refusal with no decision model is a terminal cell failure", async () => {
    const asked = splitSystemOneQuestions([columns.type]).asked;
    const plan = planSystemOneAnswers({
      document: { caseNumber: "21 Cdo 1/2020" },
      sources: [{ id: "b1", text: "Soud rozhodl, že smlouva je kupní." }],
      language: "cs",
      questions: asked,
    });
    const { decisions, model } = await decideMany({
      usageMetering: "no_organization",
      dataClass: "customer",
      id: "case-law.research-answers",
      orgAIConfig: null,
      state: plan.state,
      questions: plan.questions,
      generator: async ({ questions }) => ({
        model: "test-generative",
        output: {
          answers: Object.keys(questions).map((id) => ({
            id,
            answer: { type: "refusal" },
            evidence: null,
          })),
        },
      }),
      client: null,
    });

    expect(model).toBe("test-generative");
    const resolved = resolveSystemOneOutcomes({
      questions: asked,
      outcomes: decodeSystemOneAnswers({ plan, questions: asked, decisions }),
      excerptByAnchor,
      courtParagraphNumbers,
      run,
    });
    expect(resolved.settled).toEqual([
      {
        columnId: "col-type",
        outcome: { state: "failed", failureReason: "model_error" },
      },
    ]);
    expect(resolved.fallbackColumnIds).toEqual([]);
  });

  test("a value outside the column's options is a terminal type failure", () => {
    const resolved = resolveSystemOneOutcomes({
      questions: askedFor(columns.type),
      outcomes: new Map([["col-type", answered("Franchise")]]),
      excerptByAnchor,
      courtParagraphNumbers,
      run,
    });
    expect(resolved.settled).toEqual([
      {
        columnId: "col-type",
        outcome: { state: "failed", failureReason: "wrong_type" },
      },
    ]);
    expect(resolved.fallbackColumnIds).toEqual([]);
  });

  test("a question the kit could not plan falls back rather than failing", () => {
    const resolved = resolveSystemOneOutcomes({
      questions: askedFor(columns.amount),
      outcomes: new Map(),
      excerptByAnchor,
      courtParagraphNumbers,
      run,
    });
    expect(resolved.settled).toEqual([]);
    expect(resolved.fallbackColumnIds).toEqual(["col-amount"]);
  });

  test("not stated is a not_stated cell for every kind the tier takes", () => {
    const contentByKind = {
      text: { version: 1, type: "text" },
      "single-select": columns.type.content,
      "multi-select": { ...columns.type.content, type: "multi-select" },
      date: { version: 1, type: "date" },
      int: { version: 1, type: "int" },
    } as const satisfies Record<
      CaseLawResearchAnswerType,
      CaseLawResearchColumnContent
    >;
    const notStated: AnswerOutcome = {
      state: "not_stated",
      source: "decision-model",
      model: "jev-1.13",
      confidence: 0.8,
      rationale: "Jev found no answer in the text (80% confidence).",
    };
    const asked = splitSystemOneQuestions(
      CASE_LAW_RESEARCH_ANSWER_TYPES.map((kind) => ({
        columnId: kind,
        question: `About ${kind}?`,
        content: contentByKind[kind],
      })),
    ).asked;
    // Every closed kind; text is the generative model's alone.
    expect(asked.map((question) => question.id)).toEqual(
      CASE_LAW_RESEARCH_ANSWER_TYPES.filter((kind) => kind !== "text"),
    );

    const resolved = resolveSystemOneOutcomes({
      questions: asked,
      outcomes: new Map(asked.map((question) => [question.id, notStated])),
      excerptByAnchor,
      courtParagraphNumbers,
      run,
    });

    expect(resolved.fallbackColumnIds).toEqual([]);
    expect(resolved.settled.map((entry) => entry.outcome)).toEqual(
      asked.map(() => ({
        state: "not_stated",
        run: {
          version: 2,
          ...run,
          rationale: notStated.rationale,
          justification: { version: 1, blocks: [] },
        },
      })),
    );
  });

  test("a retrieved state is stamped on every cell it answered", () => {
    const resolved = resolveSystemOneOutcomes({
      questions: askedFor(columns.type),
      outcomes: new Map([["col-type", answered("Lease")]]),
      excerptByAnchor,
      courtParagraphNumbers,
      run: { ...outcome, retrieved: true },
    });
    const settled = resolved.settled.at(0);
    if (settled?.outcome.state !== "answered") {
      throw new Error("expected an answered cell");
    }
    expect(settled.outcome.run.retrieved).toBe(true);
  });
});
