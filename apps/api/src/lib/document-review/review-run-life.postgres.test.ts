/**
 * The life of a document review, from any start to the last decision on it.
 *
 * Generated histories run on PostgreSQL through the application's own role:
 * reviews start from the inspector or from the table, model calls answer or
 * fail, batches run apart or overlap, reviewers decide, playbook rules change,
 * access to the matter of the reference opens and closes, and reviews repeat.
 * After every step the database is read back and compared with a model that
 * knows nothing about how the executors work.
 */

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { SafeId } from "@/api/lib/branded-types";
import {
  DOCUMENT_REVIEW_DECISION,
  DOCUMENT_REVIEW_RUN_EXECUTOR,
} from "@/api/lib/document-review/run-contract";
import type {
  DocumentReviewDecision,
  DocumentReviewFindingFlag,
  DocumentReviewRunExecutor,
} from "@/api/lib/document-review/run-contract";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  completes,
  judgedPositions,
  keptPositions,
  leadsReview,
  referenceWords,
  REVIEW_POSITIONS,
  RULE_POSITIONS,
  withReviewDesk,
} from "@/api/tests/helpers/review-run-world";
import type {
  BatchOrder,
  JudgedPosition,
  Progress,
  ReviewPosition,
  ReviewScript,
  ReviewWorld,
  RulePosition,
  RuleWording,
} from "@/api/tests/helpers/review-run-world";
import { API_TEST_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const { TABLE, WORKER } = DOCUMENT_REVIEW_RUN_EXECUTOR;
const { ACCEPTED, DISMISSED, OPEN } = DOCUMENT_REVIEW_DECISION;

// ── What people and models do ─────────────────────────

type Judgment = {
  decision: DocumentReviewDecision;
  flags: DocumentReviewFindingFlag[];
};

type Between =
  | { type: "decide"; position: ReviewPosition; judgment: Judgment }
  | { type: "reword"; position: ReviewPosition }
  | { type: "access" };

/** What happens while a review runs, between two of its batches. A decision is
 *  on the finding of the position that went first. */
type During =
  | { type: "nothing" }
  | { type: "startAgain" }
  | { type: "decide"; judgment: Judgment }
  | Exclude<Between, { type: "decide" }>;

type ReferenceAccess = "open" | "closed";

type ReviewStep = {
  type: "review";
  executor: DocumentReviewRunExecutor;
  script: ReviewScript;
  order: { first: ReviewPosition } & (
    { type: "overlap" } | { type: "apart"; during: During }
  );
};

type Step = Between | ReviewStep;

/** `same`: the models answer as they did in the review before. */
type DraftReview = Omit<ReviewStep, "script"> & {
  script: ReviewScript | "same";
};

const FIRST_SCRIPT: ReviewScript = {
  extraction: "answers",
  rules: {
    notice: { answer: "clause", grade: "deviation" },
    liability: { answer: "clause", grade: "deviation" },
  },
  reference: "different",
};

const ruleScript = (
  position: RulePosition,
  judged: ReviewScript["rules"][RulePosition],
): ReviewScript => ({
  ...FIRST_SCRIPT,
  rules: { ...FIRST_SCRIPT.rules, [position]: judged },
});

const reviewedBy = (
  executor: DocumentReviewRunExecutor,
): readonly ReviewPosition[] =>
  executor === TABLE ? RULE_POSITIONS : REVIEW_POSITIONS;

/** The order of a review, with a first position that is sure to go first
 *  whenever the review has one. */
const settledOrder = (
  { executor, order }: DraftReview,
  script: ReviewScript,
): ReviewStep["order"] => ({
  ...order,
  first:
    [order.first, ...reviewedBy(executor)].find((position) =>
      leadsReview(script, executor, position),
    ) ?? order.first,
});

/** Whether an event finds, after the first batch of a review, what it needs: a
 *  run that goes on, a finding to decide, or nothing in particular. */
const canHappen = (
  during: During,
  {
    executor,
    script,
    first,
    access: referenceAccess,
  }: Pick<ReviewStep, "executor" | "script"> & {
    first: ReviewPosition;
    access: ReferenceAccess;
  },
): boolean => {
  switch (during.type) {
    case "nothing":
    case "reword":
    case "access":
      return true;
    case "startAgain":
      return completes(script, executor) && referenceAccess === "open";
    case "decide":
      return (
        completes(script, executor) && leadsReview(script, executor, first)
      );
    default:
      during satisfies never;
      return panic("Unhandled event");
  }
};

/**
 * The steps people can take of those drafted: every decision has its finding,
 * and what happens during a review has a review to happen in. A step that would
 * do nothing is left out rather than passed over when it runs.
 */
const possibleSteps = (drafts: readonly (Between | DraftReview)[]): Step[] => {
  let script = FIRST_SCRIPT;
  let access: ReferenceAccess = "open";
  let found: readonly ReviewPosition[] = [];
  const steps: Step[] = [];
  for (const draft of drafts) {
    switch (draft.type) {
      case "decide": {
        const position = found.includes(draft.position)
          ? draft.position
          : found.at(0);
        if (position !== undefined) {
          steps.push({ ...draft, position });
        }
        break;
      }
      case "reword":
        steps.push(draft);
        break;
      case "access":
        access = access === "open" ? "closed" : "open";
        steps.push(draft);
        break;
      case "review": {
        const { executor } = draft;
        script = draft.script === "same" ? script : draft.script;
        const starts = executor === TABLE || access === "open";
        const order = settledOrder(draft, script);
        const settled =
          order.type === "apart" &&
          !(
            starts &&
            canHappen(order.during, {
              executor,
              script,
              first: order.first,
              access,
            })
          )
            ? { ...order, during: { type: "nothing" as const } }
            : order;
        steps.push({ type: "review", executor, script, order: settled });
        if (settled.type === "apart" && settled.during.type === "access") {
          access = access === "open" ? "closed" : "open";
        }
        if (starts && completes(script, executor)) {
          found = reviewedBy(executor);
        }
        break;
      }
      default:
        draft satisfies never;
        panic("Unhandled step");
    }
  }
  return steps;
};

const anyPosition = fc.constantFrom(...REVIEW_POSITIONS);

/** Judgments a later review can inherit. */
const lastingJudgment = fc.constantFrom<Judgment[]>(
  { decision: ACCEPTED, flags: [] },
  { decision: DISMISSED, flags: [] },
  { decision: DISMISSED, flags: ["follow-up"] },
  { decision: OPEN, flags: ["important"] },
);

const decide = fc.record({
  type: fc.constant("decide" as const),
  position: anyPosition,
  judgment: fc.oneof(
    { weight: 4, arbitrary: lastingJudgment },
    {
      weight: 1,
      arbitrary: fc.constant<Judgment>({ decision: OPEN, flags: [] }),
    },
  ),
});
const reword = fc.record({
  type: fc.constant("reword" as const),
  position: anyPosition,
});
const access = fc.constant({ type: "access" as const });
const nothing = fc.constant({ type: "nothing" as const });
const startAgain = fc.constant({ type: "startAgain" as const });

const ruleAnswer = fc.record({
  answer: fc.oneof(
    { weight: 5, arbitrary: fc.constant("clause" as const) },
    {
      weight: 4,
      arbitrary: fc.constantFrom(
        "otherClause" as const,
        "notStated" as const,
        "refused" as const,
      ),
    },
  ),
  grade: fc.constantFrom(
    "deviation" as const,
    "compliant" as const,
    "fallback" as const,
    "callFails" as const,
    "timesOut" as const,
  ),
});

const anyScript: fc.Arbitrary<ReviewScript> = fc.record({
  extraction: fc.oneof(
    { weight: 7, arbitrary: fc.constant("answers" as const) },
    { weight: 1, arbitrary: fc.constant("callFails" as const) },
  ),
  rules: fc.record({ notice: ruleAnswer, liability: ruleAnswer }),
  reference: fc.constantFrom(
    "different" as const,
    "aligned" as const,
    "callFails" as const,
  ),
});
const sameOrAnyScript = fc.oneof(fc.constant("same" as const), anyScript);

const orders = (
  executor: DocumentReviewRunExecutor,
  during: fc.Arbitrary<During>,
): fc.Arbitrary<ReviewStep["order"]> => {
  const first = fc.constantFrom(...reviewedBy(executor));
  return fc.oneof(
    fc.record({ type: fc.constant("overlap" as const), first }),
    fc.record({ type: fc.constant("apart" as const), first, during }),
  );
};

const reviewBy = (
  executor: DocumentReviewRunExecutor,
  script: fc.Arbitrary<DraftReview["script"]>,
  during: fc.Arbitrary<During> = nothing,
): fc.Arbitrary<DraftReview> =>
  fc.record({
    type: fc.constant("review" as const),
    executor: fc.constant(executor),
    script,
    order: orders(executor, during),
  });

/** A review that completes, then any mix of steps in any order. */
const anyHistory = fc
  .tuple(
    fc.constantFrom(TABLE, WORKER).chain((executor) =>
      reviewBy(
        executor,
        anyScript.filter((script) => completes(script, executor)),
        fc.oneof(startAgain, decide, reword, access),
      ),
    ),
    fc.array(
      fc.oneof(
        ...[TABLE, WORKER].map((executor) => ({
          weight: 3,
          arbitrary: reviewBy(
            executor,
            sameOrAnyScript,
            fc.oneof(nothing, startAgain, decide, reword, access),
          ),
        })),
        { weight: 4, arbitrary: decide },
        { weight: 1, arbitrary: reword },
        { weight: 1, arbitrary: access },
      ),
      { minLength: 2, maxLength: 4, size: "max" },
    ),
  )
  .map(([opening, steps]) => possibleSteps([opening, ...steps]));

/** Two reviews whose batches overlap. In the table's first one, the batch that
 *  goes first runs out of time while the other is graded. */
const overlappingHistory = (executor: DocumentReviewRunExecutor) => {
  const overlapping = (script: ReviewScript, first: ReviewPosition) => ({
    type: "review" as const,
    executor,
    script,
    order: { type: "overlap" as const, first },
  });
  return fc
    .tuple(
      anyScript,
      fc.constantFrom(...RULE_POSITIONS),
      anyScript,
      fc.constantFrom(...reviewedBy(executor)),
    )
    .map(([opening, timedOut, script, first]) =>
      possibleSteps([
        executor === TABLE
          ? overlapping(
              ruleScript(timedOut, { answer: "clause", grade: "timesOut" }),
              timedOut,
            )
          : overlapping({ ...opening, extraction: "answers" }, first),
        overlapping({ ...script, extraction: "answers" }, first),
      ]),
    );
};

/** One review for every way a model call can fail, in any order. */
const failingHistory = (executor: DocumentReviewRunExecutor) =>
  fc
    .constantFrom(...RULE_POSITIONS)
    .chain((position) => {
      const scripts: ReviewScript[] = [
        { ...FIRST_SCRIPT, extraction: "callFails" },
        ruleScript(position, { answer: "refused", grade: "deviation" }),
        ruleScript(position, { answer: "clause", grade: "callFails" }),
        // The table never compares with the reference, and the inspector's
        // comparisons of rules have no time limit of their own.
        executor === TABLE
          ? ruleScript(position, { answer: "clause", grade: "timesOut" })
          : { ...FIRST_SCRIPT, reference: "callFails" },
      ];
      return fc.shuffledSubarray(scripts, { minLength: scripts.length });
    })
    .chain((scripts) =>
      fc.tuple(
        ...scripts.map((script) => reviewBy(executor, fc.constant(script))),
      ),
    )
    .map(possibleSteps);

/** A decision on one finding, the same review again, and once more after the
 *  rule of that finding changed. */
const repeatedHistory = (executor: DocumentReviewRunExecutor) => {
  const review = (during?: fc.Arbitrary<During>) =>
    reviewBy(executor, fc.constant("same" as const), during);
  return fc
    .tuple(
      review(),
      fc.constantFrom(...reviewedBy(executor)),
      lastingJudgment,
      review(fc.oneof(nothing, decide, reword)),
      review(),
    )
    .map(([opening, position, judgment, again, afterwards]) =>
      possibleSteps([
        opening,
        { type: "decide", position, judgment },
        again,
        { type: "reword", position },
        afterwards,
      ]),
    );
};

/** Reviews against a reference in a matter that closes, between two reviews or
 *  in the middle of one, and may open again. */
const referenceHistory = fc
  .tuple(
    reviewBy(WORKER, fc.constant("same" as const)),
    fc.oneof(access, reviewBy(WORKER, sameOrAnyScript, access)),
    fc.array(
      fc.oneof(
        { weight: 1, arbitrary: access },
        {
          weight: 2,
          arbitrary: reviewBy(
            WORKER,
            sameOrAnyScript,
            fc.oneof(nothing, access),
          ),
        },
      ),
      { minLength: 1, maxLength: 2 },
    ),
  )
  .map(([opening, closing, steps]) =>
    possibleSteps([opening, closing, ...steps]),
  );

// ── The model ─────────────────────────────────────────

type ExpectedFinding = JudgedPosition &
  Judgment & {
    /** The rule wording the review compared with. */
    wording: RuleWording;
  };

type CompletedReview = {
  runId: SafeId<"documentReviewRun">;
  findings: ExpectedFinding[];
};

type Model = {
  wordings: Record<ReviewPosition, RuleWording>;
  referenceAccess: ReferenceAccess;
  latest: CompletedReview | null;
};

const isUntouched = ({ decision, flags }: Judgment): boolean =>
  decision === OPEN && flags.length === 0;

/** What a new finding inherits: the judgment on the same outcome, found on the
 *  same evidence, against the same rule, in the review completed before it. */
const inheritedJudgment = (
  finding: Omit<ExpectedFinding, keyof Judgment>,
  latest: CompletedReview | null,
): Judgment => {
  const before = latest?.findings.find(
    (candidate) =>
      candidate.position === finding.position &&
      candidate.outcome === finding.outcome &&
      candidate.evidence === finding.evidence &&
      candidate.wording === finding.wording,
  );
  return before === undefined
    ? { decision: OPEN, flags: [] }
    : { decision: before.decision, flags: before.flags };
};

/** What holds after every single commit of a run. */
const expectSteadyProgress = (
  executor: DocumentReviewRunExecutor,
  order: BatchOrder["type"],
  seen: readonly Progress[],
): void => {
  expect(seen).not.toEqual([]);
  let failedWith: number | null = null;
  for (const { status, completed, findings } of seen) {
    // The inspector's review counts once more when all its batches are in, so
    // only batches of it that overlap may leave the count behind in between.
    if (status !== "running" || executor === TABLE || order === "apart") {
      expect(completed).toBe(findings);
    }
    if (failedWith !== null) {
      expect({ status, findings }).toEqual({
        status: "failed",
        findings: failedWith,
      });
    }
    if (status === "failed") {
      failedWith ??= findings;
    }
  }
};

const other = (wording: RuleWording): RuleWording =>
  wording === "first" ? "second" : "first";

const live = async (world: ReviewWorld, history: Step[]): Promise<void> => {
  const model: Model = {
    wordings: { notice: "first", liability: "first", payment: "first" },
    referenceAccess: "open",
    latest: null,
  };

  const expectReferencePrivate = async (
    runId: SafeId<"documentReviewRun">,
    showsReference: boolean,
  ) => {
    const views = {
      colleague: await world.readAs("colleague", runId),
      reviewer: await world.readAs("reviewer", runId),
    };
    const shown = (view: string) =>
      referenceWords.filter((words) => view.includes(words));
    expect(shown(views.colleague)).toEqual([]);
    if (model.referenceAccess === "closed") {
      expect(shown(views.reviewer)).toEqual([]);
    } else if (showsReference) {
      expect(shown(views.reviewer)).not.toEqual([]);
    }
  };

  /** The whole stored run: how it ended, and exactly the findings it holds. */
  const expectStored = async (
    { runId, findings }: CompletedReview,
    executor: DocumentReviewRunExecutor,
    end: "completed" | "failed",
  ) => {
    const staged =
      end === "completed" &&
      executor === WORKER &&
      model.referenceAccess === "open";
    // A finding someone already decided is no longer a proposal.
    const isProposal = ({ proposesFix, decision }: ExpectedFinding) =>
      end === "completed" && proposesFix && decision === OPEN;
    expect(await world.readRun(runId)).toEqual({
      status: end,
      errorCode: end === "completed" ? null : "playbook_check_failed",
      total: reviewedBy(executor).length,
      completed: findings.length,
      fixesWithheld: staged ? 0 : findings.filter(isProposal).length,
      findings: findings.map((finding) => ({
        id: expect.any(String),
        position: finding.position,
        outcome: finding.outcome,
        rationale: finding.rationale,
        extracted: finding.extracted,
        proposesFix: finding.proposesFix,
        decision: finding.decision,
        flags: finding.flags,
        suggestedFrom:
          staged && isProposal(finding) ? [world.referenceMatterId] : null,
      })),
    });
  };

  const between = async (step: Between): Promise<void> => {
    switch (step.type) {
      case "decide": {
        const { latest } = model;
        const finding = latest?.findings.find(
          (candidate) => candidate.position === step.position,
        );
        if (!latest || !finding) {
          return panic("There is no finding to decide");
        }
        await world.decide({
          runId: latest.runId,
          position: step.position,
          ...step.judgment,
        });
        finding.decision = step.judgment.decision;
        finding.flags = step.judgment.flags;
        return;
      }
      case "reword": {
        const wording = other(model.wordings[step.position]);
        // One save holds every position, and nobody saves a quotation from a
        // matter they cannot open.
        const maySave = model.referenceAccess === "open";
        expect(await world.rewordRule(step.position, wording)).toBe(
          maySave ? "saved" : "refused",
        );
        if (maySave) {
          model.wordings[step.position] = wording;
        }
        return;
      }
      case "access":
        model.referenceAccess =
          model.referenceAccess === "open" ? "closed" : "open";
        await world.setReferenceAccess(model.referenceAccess);
        return;
      default:
        step satisfies never;
        panic("Unhandled step");
    }
  };

  const reviewDocument = async ({
    executor,
    script,
    order,
  }: ReviewStep): Promise<void> => {
    const wordings = { ...model.wordings };
    // The standard's words are read under the reviewer's own access.
    const mayStart = executor === TABLE || model.referenceAccess === "open";
    const judgedMidway = new Map<ReviewPosition, Judgment>();

    const started = await world.startReview({
      executor,
      script,
      order:
        order.type === "overlap"
          ? order
          : {
              type: "apart",
              first: order.first,
              afterFirstBatch: async (runId) => {
                const { during } = order;
                switch (during.type) {
                  case "nothing":
                    return;
                  case "startAgain":
                    expect(await world.startAgain()).toBe(false);
                    return;
                  case "decide":
                    await world.decide({
                      runId,
                      position: order.first,
                      ...during.judgment,
                    });
                    judgedMidway.set(order.first, during.judgment);
                    return;
                  case "reword":
                  case "access":
                    await between(during);
                    return;
                  default:
                    during satisfies never;
                    panic("Unhandled event");
                }
              },
            },
    });

    if (!mayStart) {
      expect(started.type).toBe("refused");
      return;
    }
    if (started.type === "refused") {
      return panic("The review was refused");
    }
    const { runId, seen } = started;
    expectSteadyProgress(executor, order.type, seen);

    if (!completes(script, executor)) {
      // What was compared before the failure stands; nothing stands in for
      // what was not.
      const kept = keptPositions(script, executor, order.first).map(
        (judged): ExpectedFinding => ({
          ...judged,
          wording: wordings[judged.position],
          decision: OPEN,
          flags: [],
        }),
      );
      await expectStored({ runId, findings: kept }, executor, "failed");
      expect(seen.at(-1)).toEqual({
        status: "failed",
        completed: kept.length,
        findings: kept.length,
      });
      await expectReferencePrivate(runId, false);
      return;
    }

    const findings = judgedPositions(script, executor).map((judged) => {
      const finding = { ...judged, wording: wordings[judged.position] };
      const own = judgedMidway.get(judged.position);
      return {
        ...finding,
        ...(own === undefined || isUntouched(own)
          ? inheritedJudgment(finding, model.latest)
          : own),
      };
    });
    model.latest = { runId, findings };
    await expectStored(model.latest, executor, "completed");
    expect(seen.at(-1)).toEqual({
      status: "completed",
      completed: findings.length,
      findings: findings.length,
    });
    await expectReferencePrivate(runId, executor === WORKER);
  };

  for (const step of history) {
    if (step.type === "review") {
      await reviewDocument(step);
    } else {
      await between(step);
    }
  }
};

// One test per shape of history, each a fixed number of short histories. A
// counterexample is reported as generated: shrinking it would run many more.
const OVERLAP = "overlapping batches of a review by the %s leave one true run";
const FAILURE = "a model call that fails in a review by the %s is no answer";
const REPEAT = "a repeated review by the %s keeps the decisions that apply";
const REFERENCE = "a reference in another matter stays in that matter";
const ANY = "every history of reviews ends as its models answered";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("the life of a document review", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("the life of a document review", () => {
    const limit = propertyTestTimeout(API_TEST_TIMEOUT_MS);
    const executors = [TABLE, WORKER];

    /** Checks that every history of a shape can be lived, at one desk. */
    const checkLives = async (
      history: fc.Arbitrary<Step[]>,
      check: (lives: fc.IAsyncProperty<[Step[]]>) => Promise<void>,
    ) =>
      await withGatedTestClients(
        databaseUrl,
        async ({ openClient }) =>
          await withReviewDesk(
            openClient,
            async (openWorld) =>
              await check(
                fc.asyncProperty(
                  history,
                  async (steps) => await live(await openWorld(), steps),
                ),
              ),
          ),
      );

    // timeout: the runner's own limit, scaled with the nightly run count.
    test.each(executors)(
      OVERLAP,
      async (executor) =>
        await checkLives(
          overlappingHistory(executor),
          async (lives) =>
            await assertProperty(OVERLAP, lives, {
              numRuns: 3,
              endOnFailure: true,
            }),
        ),
      limit,
    );

    // timeout: the runner's own limit, scaled with the nightly run count.
    test.each(executors)(
      FAILURE,
      async (executor) =>
        await checkLives(
          failingHistory(executor),
          async (lives) =>
            await assertProperty(FAILURE, lives, {
              numRuns: 2,
              endOnFailure: true,
            }),
        ),
      limit,
    );

    // timeout: the runner's own limit, scaled with the nightly run count.
    test.each(executors)(
      REPEAT,
      async (executor) =>
        await checkLives(
          repeatedHistory(executor),
          async (lives) =>
            await assertProperty(REPEAT, lives, {
              numRuns: 2,
              endOnFailure: true,
            }),
        ),
      limit,
    );

    // timeout: the runner's own limit, scaled with the nightly run count.
    test(
      REFERENCE,
      async () =>
        await checkLives(
          referenceHistory,
          async (lives) =>
            await assertProperty(REFERENCE, lives, {
              numRuns: 3,
              endOnFailure: true,
            }),
        ),
      limit,
    );

    // timeout: the runner's own limit, scaled with the nightly run count.
    test(
      ANY,
      async () =>
        await checkLives(
          anyHistory,
          async (lives) =>
            await assertProperty(ANY, lives, {
              numRuns: 4,
              endOnFailure: true,
            }),
        ),
      limit,
    );
  });
}
