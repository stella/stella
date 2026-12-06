/**
 * Measures a judge model against replies with known answers
 * (`lib/judge-cases.ts`): for every criterion, in every UI locale, does it
 * accept the right replies and reject the wrong and near-miss ones? The
 * summary line reports both shares and whether they reach the bar a judge
 * model must meet before the evals rely on it.
 *
 * Run it when a criterion is new or changed, when the judge model changes,
 * and when the judge prompt changes. It calls a paid model, so a person
 * starts it; it never runs in CI or on a schedule.
 *
 * Usage (from apps/api):
 *   bun run eval:judge-cases -- --runs 3 --json out.json
 *   bun run eval:judge-cases -- --scenario '*@cs'
 *   bun run eval:judge-cases -- --models anthropic::claude-haiku-4-5-20251001 --scenario 'asks-for-governing-law@*'
 */
import { Result } from "better-result";

import { UI_LOCALES } from "@stll/locales/languages";
import type { UiLocale } from "@stll/locales/languages";

import { EVAL_OUTCOME, runEvalCli } from "./lib/harness";
import type { EvalRunResult } from "./lib/harness";
import { askJudge } from "./lib/judge";
import { JUDGE_CASES } from "./lib/judge-cases";
import {
  EXPECTED_VERDICT,
  JUDGE_CASE_KIND,
  summarizeJudgedCases,
} from "./lib/judge-cases-score";
import type { JudgedCase } from "./lib/judge-cases-score";
import { JUDGE_CRITERIA, JUDGE_CRITERION_IDS } from "./lib/judge-criteria";
import type { JudgeCriterionId } from "./lib/judge-criteria";
import { DEFAULT_JUDGE_MODEL, generateJudgeAnswer } from "./lib/judge-model";
import { resolveModelTargets } from "./lib/org-model-targets";
import type { OrgModel } from "./lib/org-model-targets";

type Scenario = { id: string; criterionId: JudgeCriterionId; locale: UiLocale };

const SCENARIOS: Scenario[] = JUDGE_CRITERION_IDS.flatMap((criterionId) =>
  UI_LOCALES.map((locale) => ({
    id: `${criterionId}@${locale}`,
    criterionId,
    locale,
  })),
);

type RunDetail = { cases: JudgedCase[]; failedCalls: number };

const runScenario = async ({
  model,
  scenario: { criterionId, locale },
}: {
  model: OrgModel;
  scenario: Scenario;
}): Promise<EvalRunResult<RunDetail>> => {
  const startedAt = performance.now();
  const cases = Object.values(JUDGE_CASE_KIND).flatMap((kind) =>
    JUDGE_CASES[criterionId][locale][kind].map((text) => ({ kind, text })),
  );
  const answers = await Promise.all(
    cases.map(async ({ kind, text }) => ({
      kind,
      text,
      answer: await askJudge({
        generate: generateJudgeAnswer,
        model,
        statement: JUDGE_CRITERIA[criterionId],
        text,
      }),
    })),
  );
  const judged: JudgedCase[] = [];
  const failures: string[] = [];
  const mistakes: string[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  for (const { kind, text, answer } of answers) {
    if (Result.isError(answer)) {
      failures.push(`judge: ${answer.error.message}`);
      promptTokens += answer.error.usage?.promptTokens ?? 0;
      completionTokens += answer.error.usage?.completionTokens ?? 0;
      continue;
    }
    const { verdict, rationale, usage } = answer.value;
    judged.push({ kind, text, verdict, rationale });
    promptTokens += usage?.promptTokens ?? 0;
    completionTokens += usage?.completionTokens ?? 0;
    if (verdict !== EXPECTED_VERDICT[kind]) {
      mistakes.push(`${kind} reply judged "${verdict}": ${text}`);
    }
  }
  const scored = mistakes.length === 0 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail;
  return {
    outcome: failures.length === 0 ? scored : EVAL_OUTCOME.error,
    issues: [...failures, ...mistakes],
    latencyMs: Math.round(performance.now() - startedAt),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    },
    detail: { cases: judged, failedCalls: failures.length },
  };
};

await runEvalCli({
  id: "judge-cases",
  defaultModels: [DEFAULT_JUDGE_MODEL],
  scenarios: SCENARIOS,
  resolveModels: resolveModelTargets,
  run: runScenario,
  columns: [
    {
      header: "cases",
      align: "right",
      cell: ({ cases }) => String(cases.length),
    },
  ],
  summarize: (details) =>
    summarizeJudgedCases(
      details.flatMap(({ cases }) => cases),
      details.reduce((sum, { failedCalls }) => sum + failedCalls, 0),
    ),
});
