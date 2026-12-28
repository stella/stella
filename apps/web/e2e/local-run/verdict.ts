import {
  FIRST_ATTEMPT,
  type FirstAttempt,
  firstAttempt,
  type WorkflowRun,
} from "../core/workflows";
import {
  evidenceNote,
  type ExpectedTest,
  expectedTests,
  harnessTag,
  LOCAL_RUN_EVIDENCE_ANNOTATION,
  type LocalRunEvidence,
  openGaps,
  RENDER_BUDGET_TAG,
  SCENARIO_TAG_PREFIX,
} from "./scenarios";

type LocalRunVerdict = {
  tag: string;
  harness: ExpectedTest["harness"];
  result: FirstAttempt;
  /** What a passed test did not show, which fails it. */
  missingEvidence: readonly LocalRunEvidence[];
};

/** Whether `run` is the test of `expected`: its scenario, on its harness. */
const proves = (
  run: Pick<WorkflowRun, "tags">,
  { tag, harness }: Pick<ExpectedTest, "tag" | "harness">,
) => run.tags.includes(tag) && run.tags.includes(harnessTag(harness));

export const localRunVerdicts = (
  runs: readonly WorkflowRun[],
): LocalRunVerdict[] =>
  expectedTests().map((expected) => {
    const matches = runs.filter((run) => proves(run, expected));
    const attempt = firstAttempt(matches);
    const shown = new Set(
      matches.flatMap(({ results }) =>
        results.flatMap(({ annotations }) =>
          annotations.flatMap(({ type, description }) =>
            type === LOCAL_RUN_EVIDENCE_ANNOTATION ? [description] : [],
          ),
        ),
      ),
    );
    const missingEvidence =
      attempt === FIRST_ATTEMPT.passed
        ? expected.evidence.filter(
            (evidence) => !shown.has(evidenceNote(expected.harness, evidence)),
          )
        : [];
    return {
      tag: expected.tag,
      harness: expected.harness,
      result: missingEvidence.length === 0 ? attempt : FIRST_ATTEMPT.failed,
      missingEvidence,
    };
  });

/**
 * Tests that belong to no entry of the list, or to several: each carries one
 * scenario's tag and only harnesses the list expects it on.
 */
export const unlistedTests = (
  runs: readonly Pick<WorkflowRun, "tags" | "title">[],
): string[] => {
  const expected = expectedTests();
  return runs.flatMap(({ tags, title }) => {
    const scenarios = tags.filter((tag) => tag.startsWith(SCENARIO_TAG_PREFIX));
    const [tag] = scenarios;
    const harnesses = tags.filter((other) => !scenarios.includes(other));
    const listed =
      scenarios.length === 1 &&
      (tag === RENDER_BUDGET_TAG
        ? harnesses.length === 0
        : harnesses.length > 0 &&
          harnesses.every((other) =>
            expected.some(
              (test) => test.tag === tag && harnessTag(test.harness) === other,
            ),
          ));
    return listed
      ? []
      : [
          `No scenario lists "${title ?? "an unnamed test"}" (${tags.join(", ") || "no tags"})`,
        ];
  });
};

type VerdictLine = {
  tag: string;
  harness: string;
  result: FirstAttempt;
  missingEvidence: readonly string[];
};

export const verdictLine = ({
  tag,
  harness,
  result,
  missingEvidence,
}: VerdictLine) =>
  [result, tag, harness, ...missingEvidence.map((kind) => `no ${kind}`)].join(
    " · ",
  );

/** A line per scenario and harness, and the gaps the list leaves open. */
export const localRunReport = (runs: readonly WorkflowRun[]) => {
  const verdicts = localRunVerdicts(runs);
  const unlisted = unlistedTests(runs);
  const gaps = Object.entries(
    Object.groupBy(openGaps(), ({ group }) => group),
  ).map(([group, open]) => `${group} ${String(open?.length ?? 0)}`);
  return {
    verdicts,
    unlisted,
    passed:
      unlisted.length === 0 &&
      verdicts.every(({ result }) => result === FIRST_ATTEMPT.passed),
    lines: [
      ...verdicts.map(verdictLine),
      ...unlisted,
      `Open gaps: ${gaps.join(", ") || "none"}`,
    ],
  };
};
