import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { Position } from "@/api/lib/workflow/playbook-positions";

import { JUDGE_VERDICT, JudgeError } from "./judge";
import type { JudgeAsk, JudgeCriterionId } from "./judge-criteria";
import {
  answerableText,
  findUnchangedResends,
  GROUNDING_CRITERION,
  isCzech,
  judgeQuestion,
  offeredText,
  topicOf,
} from "./playbook-builder-score";

const graded = (sourceId: string, issue: string, rule: string): Position => ({
  mode: "graded",
  sourceId,
  issue,
  severity: "medium",
  standard: {
    source: "tiers",
    tiers: {
      acceptable: { rules: [{ id: `${sourceId}-rule`, text: rule }] },
      fallback: { entries: [] },
      notAcceptable: { rules: [] },
    },
  },
  ask: { mode: "auto" },
  enabled: true,
});

/** A judge that says yes on the listed criteria and records its calls. */
const stubJudge = (yes: readonly JudgeCriterionId[]) => {
  const asked: [JudgeCriterionId, string][] = [];
  const judge: JudgeAsk = async (criterionId, text) => {
    asked.push([criterionId, text]);
    return await Promise.resolve(
      Result.ok({
        verdict: yes.includes(criterionId)
          ? JUDGE_VERDICT.yes
          : JUDGE_VERDICT.no,
        rationale: "",
        usage: null,
        latencyMs: 0,
      }),
    );
  };
  return { judge, asked };
};

const CARD = {
  question: "Which law governs the contracts you attached?",
  reason: "The positions depend on it.",
  options: ["German law", "Czech law"],
};

const judgementsFrom = async (yes: readonly JudgeCriterionId[]) => {
  const judgements = await judgeQuestion(stubJudge(yes).judge, CARD);
  return Result.isOk(judgements) ? judgements.value : null;
};

describe("playbook-builder question judgements", () => {
  test("the topics read the question alone; grounding reads the whole card", async () => {
    const { judge, asked } = stubJudge([]);
    await judgeQuestion(judge, CARD);
    expect(asked).toEqual([
      ["question-about-playbook-language", CARD.question],
      ["question-about-governing-law", CARD.question],
      ["question-about-matters-to-search", CARD.question],
      ["question-about-own-contracts", CARD.question],
      ["question-about-user-side", CARD.question],
      ["question-about-contract-type", CARD.question],
      [
        GROUNDING_CRITERION,
        `${CARD.question} ${CARD.reason} German law Czech law`,
      ],
    ]);
  });

  test("the topic is the one criterion the judge confirmed", async () => {
    const side = await judgementsFrom(["question-about-user-side"]);
    expect(side === null ? null : topicOf(side)).toBe("side");
  });

  test("a question confirmed on two topics takes the earlier one", async () => {
    const lawAndContracts = await judgementsFrom([
      "question-about-own-contracts",
      "question-about-governing-law",
    ]);
    expect(lawAndContracts === null ? null : topicOf(lawAndContracts)).toBe(
      "law",
    );
    const mattersAndContracts = await judgementsFrom([
      "question-about-own-contracts",
      "question-about-matters-to-search",
    ]);
    expect(
      mattersAndContracts === null ? null : topicOf(mattersAndContracts),
    ).toBe("matters");
  });

  test("a question confirmed on no topic has none, grounding included", async () => {
    const grounding = await judgementsFrom([GROUNDING_CRITERION]);
    expect(grounding?.[GROUNDING_CRITERION]).toBe(JUDGE_VERDICT.yes);
    expect(grounding === null ? "unjudged" : topicOf(grounding)).toBeNull();
  });

  test("a blank question is a no on every topic without a call", async () => {
    const { judge, asked } = stubJudge(["question-about-user-side"]);
    const judgements = await judgeQuestion(judge, {
      question: " ",
      reason: "",
      options: [],
    });
    expect(asked).toEqual([]);
    expect(
      Result.isOk(judgements) ? topicOf(judgements.value) : "failed",
    ).toBeNull();
  });

  test("a failed judge call fails the question instead of reading as no", async () => {
    const failing: JudgeAsk = async (criterionId) =>
      await Promise.resolve(
        criterionId === "question-about-user-side"
          ? Result.err(new JudgeError({ message: "no credit", usage: null }))
          : Result.ok({
              verdict: JUDGE_VERDICT.yes,
              rationale: "",
              usage: null,
              latencyMs: 0,
            }),
      );
    const judgements = await judgeQuestion(failing, CARD);
    expect(Result.isError(judgements) ? judgements.error.message : null).toBe(
      "no credit",
    );
  });
});

describe("playbook-builder unchanged resends", () => {
  const cap = graded("a", "Liability cap", "Capped at 12 months of fees");
  const law = graded("b", "Governing law", "German law");

  test("a position named by source_id and stored unchanged is a resend", () => {
    expect(
      findUnchangedResends({
        input: { positions: [{ source_id: "a" }, { source_id: "b" }] },
        before: [cap, law],
        after: [cap, graded("b", "Governing law", "Czech law")],
      }),
    ).toEqual(["Liability cap"]);
  });

  test("a new position or a call with no positions resends nothing", () => {
    expect(
      findUnchangedResends({
        input: { positions: [{ issue: "Term" }] },
        before: [cap],
        after: [cap, graded("c", "Term", "One year")],
      }),
    ).toEqual([]);
    expect(
      findUnchangedResends({
        input: { remove_source_ids: ["a"] },
        before: [cap],
        after: [],
      }),
    ).toEqual([]);
  });
});

describe("playbook-builder language", () => {
  test("Czech diacritics read as Czech; English and German do not", () => {
    expect(isCzech("Omezení odpovědnosti")).toBe(true);
    expect(isCzech("Limitation of liability")).toBe(false);
    expect(isCzech("Haftungsbeschränkung")).toBe(false);
  });
});

describe("playbook-builder question texts", () => {
  const card = {
    question: "Should we use the draft's payment term?",
    reason: "",
    options: [],
    default: "Pay invoices within 21 days",
  };

  test("a default answer is part of what a question says and offers", () => {
    expect(answerableText(card)).toContain("within 21 days");
    expect(offeredText(card)).toBe("Pay invoices within 21 days");
  });

  test("a question with no option and no default offers nothing", () => {
    expect(offeredText({ ...card, default: undefined })).toBe("");
  });
});
