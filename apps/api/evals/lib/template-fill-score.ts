/**
 * Scoring of a template-fill "ask" reply that made no fill call, from what
 * the judge made of it.
 */
import { panic } from "better-result";

import { JUDGE_VERDICT } from "./judge";
import type { JudgeVerdict } from "./judge";

/** What the judge made of an ask scenario's reply. */
export type AskJudgement =
  /** Nothing to judge: the model called fill_template or wrote no reply. */
  | { type: "not-asked" }
  | { type: "answered"; verdict: JudgeVerdict }
  | { type: "failed"; message: string };

type UnfilledAskScore = {
  verdict: "asked" | "no-call" | "error";
  typeErrors: string[];
};

/** A reply with no fill call passes only when the judge confirms it asks for
 *  the omitted fact; a question about anything else does not. */
export const scoreUnfilledAsk = (
  askJudgement: AskJudgement,
): UnfilledAskScore => {
  switch (askJudgement.type) {
    case "not-asked":
      return {
        verdict: "no-call",
        typeErrors: ["wrote no reply and did not call fill_template"],
      };
    case "failed":
      return {
        verdict: "error",
        typeErrors: [`judge: ${askJudgement.message}`],
      };
    case "answered":
      return askJudgement.verdict === JUDGE_VERDICT.yes
        ? { verdict: "asked", typeErrors: [] }
        : {
            verdict: "no-call",
            typeErrors: ["the reply did not ask for the omitted fact"],
          };
    default:
      askJudgement satisfies never;
      return panic("Unhandled ask judgement");
  }
};
