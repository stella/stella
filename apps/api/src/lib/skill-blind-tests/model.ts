import type { ChatMiddleware } from "@tanstack/ai";
import { panic, Result } from "better-result";
import type * as v from "valibot";

import type {
  SkillBlindTestComparison,
  SkillBlindTestPoint,
} from "@stll/api-contract/skill-blind-test";

import { runSubagent } from "@/api/handlers/chat/subagent-runner";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { resolveCaching } from "@/api/lib/ai-config";
import {
  generateArtefact,
  readUnsourcedArtefact,
} from "@/api/lib/ai-generation/provenance";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { DocumentMessages, DocumentPrompt } from "@/api/lib/prompt-safety";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import {
  blindTestModelByName,
  resolveBlindTestModel,
} from "@/api/lib/skill-blind-tests/answer-model";
import {
  causesSchema,
  labelAnswers,
  listedPointsSchema,
  matchingSchema,
  pointsNeedingCause,
  settleCauses,
  settleMatching,
  settlePoints,
  withoutCauses,
} from "@/api/lib/skill-blind-tests/comparison";
import type {
  SkillFileText,
  SkillReading,
} from "@/api/lib/skill-blind-tests/comparison";
import {
  BLIND_TEST_MODEL_TASK,
  BLIND_TEST_USAGE_ACTION,
  MIN_OUTPUT_TOKENS,
  SKILL_ANSWER_MAX_STEPS,
  SKILL_READING_CHARS,
  tokensForChars,
} from "@/api/lib/skill-blind-tests/contract";
import type {
  BlindInput,
  BlindStepEnd,
  FrozenSkill,
  StoredAnswer,
} from "@/api/lib/skill-blind-tests/contract";
import {
  answerOutputBudget,
  comparisonOutputBudget,
} from "@/api/lib/skill-blind-tests/output-budget";
import {
  answerSystemPrompt,
  CAUSES_PROMPT,
  causesText,
  documentsText,
  LIST_POINTS_PROMPT,
  MATCHING_PROMPT,
  matchingText,
  outcomeText,
} from "@/api/lib/skill-blind-tests/prompts";
import { frozenSkillTools } from "@/api/lib/skill-blind-tests/skill-answer-tools";
import type { SkillReads } from "@/api/lib/skill-blind-tests/skill-answer-tools";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import type {
  DispatchedRequest,
  resolveTanStackTextModel,
} from "@/api/lib/tanstack-ai-generate";
import { formatModelRef } from "@/api/lib/tanstack-ai-models";

const SERVICE_TIER = "standard" as const;
const CALL_TIMEOUT_MS = 180_000;
const FEATURE = "skill-blind-test";
/** A test reads documents of a matter and a skill, never a stored decision. */
const NO_DECISION_SOURCES = { decisionIds: [], inputs: [] } as const;
const ANSWER_FAILED = failureSink({
  event: "skillblindtest.answer_failed",
  expected: [],
});
const MODEL_UNAVAILABLE = failureSink({
  event: "skillblindtest.model_unavailable",
  expected: [],
});

export type BlindTestModelDeps = {
  abortSignal: AbortSignal;
  actor: RootRunActor<"skillBlindTest">;
  admission: ModelDispatchAdmission;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  /**
   * Stores what the next call may take against the test's ceiling, before the
   * call: a worker that dies in it has still counted it. An error is why the
   * call must not be made, the author's stop and a lost matter included.
   */
  reserveTokens: (tokens: number) => Promise<Result<void, BlindStepEnd>>;
  /** Puts what a call used in the place of what was set aside for it. */
  settleTokens: (call: { reserved: number; used: number }) => Promise<void>;
  /** Asked before every file handed to a run, and before a call sent again. */
  mayContinue: () => Promise<Result<void, BlindStepEnd>>;
  resolveTextModel: typeof resolveTanStackTextModel;
};

/**
 * The most a call may answer with: the limit its own request carries. Every
 * request of a test states an output budget, so each one has a limit.
 */
const outputLimitOf = ({ outputCeiling }: DispatchedRequest): number =>
  outputCeiling ?? panic("A blind test request carries no output limit");

type CallTokens = { promptTokens: number; outputLimit: number };

/** Counts the calls of one step against the test's ceiling, one by one. */
const callBudget = (deps: BlindTestModelDeps) => {
  let reserved: number | null = null;
  return {
    /** Whether a call was set aside for and has reported no use yet. */
    isReserved: () => reserved !== null,
    reserve: async ({
      outputLimit,
      promptTokens,
    }: CallTokens): Promise<Result<void, BlindStepEnd>> => {
      if (outputLimit < MIN_OUTPUT_TOKENS) {
        return Result.err("token_limit");
      }
      const tokens = promptTokens + outputLimit;
      const result = await deps.reserveTokens(tokens);
      if (Result.isOk(result)) {
        reserved = tokens;
      }
      return result;
    },
    /** A call that reports nothing keeps what was set aside for it. */
    settle: async (used: number): Promise<void> => {
      if (reserved === null || used <= 0) {
        return;
      }
      const call = { reserved, used };
      reserved = null;
      await deps.settleTokens(call);
    },
  };
};

export type AnswerModel = {
  modelRef: string;
  /** The selection to ask for; absent where only the task leads to it. */
  modelId: string | undefined;
};

/**
 * The model the answers come from. Two answers are compared only when one
 * model gave both, so a test that has its first answer keeps `answeredWith`
 * while it can still be reached, whatever the settings say now. Otherwise the
 * test takes the model of the settings, and its first answer is made again.
 */
export const settleAnswerModel = async (
  answeredWith: string | null,
  deps: BlindTestModelDeps,
): Promise<Result<AnswerModel, BlindStepEnd>> => {
  const source = { ...deps, organizationId: deps.actor.organizationId };
  const byName = async (modelRef: string): Promise<AnswerModel | null> => {
    const named = await blindTestModelByName(source, modelRef);
    return named === null ? null : { modelRef, modelId: named.modelId };
  };
  if (answeredWith !== null) {
    const kept = await byName(answeredWith);
    if (kept !== null) {
      return Result.ok(kept);
    }
  }
  const current = await Result.tryPromise({
    try: async () => formatModelRef(await resolveBlindTestModel(source)),
    catch: (cause) => cause,
  });
  if (Result.isError(current)) {
    observeFailure(current.error, {
      sink: MODEL_UNAVAILABLE,
      ctx: { runId: deps.actor.runId, workspaceId: deps.actor.workspaceId },
    });
    return Result.err("ai_unavailable");
  }
  // Asked for by name from the first answer on, so both are asked for alike.
  return Result.ok(
    (await byName(current.value)) ?? {
      modelRef: current.value,
      modelId: undefined,
    },
  );
};

/**
 * One answer to the fixed task, from the packet alone. The input type has no
 * room for the outcome, and the run has no tool but the skill's own two.
 */
export const answerBlind = async (
  { documents, skill }: BlindInput,
  { modelId }: AnswerModel,
  deps: BlindTestModelDeps,
): Promise<Result<StoredAnswer, BlindStepEnd>> => {
  const system = answerSystemPrompt(skill);
  const packet = documentsText(documents);
  const baseChars = system.length + packet.length;
  const maxSteps = skill === null ? 1 : SKILL_ANSWER_MAX_STEPS;
  const reads: SkillReads = { opened: new Set(), servedChars: 0, end: null };
  const budget = callBudget(deps);
  /** The step the last reservation was made for. */
  let countedStep: number | null = null;
  const accounting = (request: DispatchedRequest): ChatMiddleware => ({
    name: "skill-blind-test-tokens",
    onUsage: async (_ctx, { totalTokens }) => {
      await budget.settle(totalTokens);
    },
    // Runs before every call, one sent again included. That one counts once
    // more only when the provider billed the first, but no call is made
    // without asking whether the test still runs.
    onConfig: async ({ abort, iteration, phase }) => {
      if (phase !== "beforeModel") {
        return;
      }
      const isCounted = iteration === countedStep && budget.isReserved();
      countedStep = iteration;
      const next = isCounted
        ? await deps.mayContinue()
        : await budget.reserve({
            promptTokens: tokensForChars(baseChars + reads.servedChars),
            outputLimit: outputLimitOf(request),
          });
      if (Result.isError(next)) {
        reads.end = next.error;
        abort("The blind test may not make another model call");
      }
    },
  });
  const run = await Result.tryPromise({
    try: async () =>
      await runSubagent(
        {
          abortSignal: AbortSignal.any([
            deps.abortSignal,
            AbortSignal.timeout(CALL_TIMEOUT_MS * 2),
          ]),
          admission: deps.admission,
          organizationId: deps.actor.organizationId,
          orgAIConfig: deps.orgAIConfig,
          managedAIResidency: deps.managedAIResidency,
          task: BLIND_TEST_MODEL_TASK,
          systemSafe: system,
          systemUntrusted: "",
          messages: [
            {
              id: Bun.randomUUIDv7(),
              role: "user",
              parts: [
                { type: "text", content: packet satisfies DocumentPrompt },
              ],
            },
          ],
          tenantWorkspaceIds: [deps.actor.workspaceId],
          tools:
            skill === null
              ? {}
              : frozenSkillTools(skill, {
                  mayContinue: deps.mayContinue,
                  reads,
                }),
          maxSteps,
          modelId,
          outputTokenBudget: answerOutputBudget({ documents, skill }),
          middleware: (request) => [accounting(request)],
          stopRequested: () => reads.end !== null,
          delegationDepth: 1,
          metering: {
            feature: FEATURE,
            safeDb: deps.actor.writeSafeDb,
            serviceTier: SERVICE_TIER,
            sessionId: deps.actor.runId,
            traceId: Bun.randomUUIDv7(),
            userId: deps.actor.userId,
            workspaceId: deps.actor.workspaceId,
          },
          thirdPartyBoundary: { type: "raw" },
        },
        { resolveModel: deps.resolveTextModel },
      ),
    catch: (cause) => cause,
  });
  if (reads.end !== null) {
    return Result.err(reads.end);
  }
  if (Result.isError(run)) {
    observeFailure(run.error, {
      sink: ANSWER_FAILED,
      ctx: { runId: deps.actor.runId, workspaceId: deps.actor.workspaceId },
    });
    return Result.err("answer_failed");
  }
  return run.value.outcome === "completed" && run.value.text.trim().length > 0
    ? Result.ok({ text: run.value.text, filesOpened: [...reads.opened] })
    : Result.err("answer_failed");
};

type StructuredStep<TSchema extends v.GenericSchema> = {
  system: string;
  content: DocumentPrompt;
  outputSchema: TSchema;
};

const generateStep = async <TSchema extends v.GenericSchema>(
  { content, outputSchema, system }: StructuredStep<TSchema>,
  deps: BlindTestModelDeps,
): Promise<Result<v.InferOutput<TSchema>, BlindStepEnd>> => {
  /** The most the calls before this one may have written: a repair is given
   *  the refused output beside the first request. */
  let writtenTokens = 0;
  /** What they reported to have written. */
  let answeredTokens = 0;
  const promptTokens = tokensForChars(system.length + content.length);
  /** Why a call was not made; set while the request runs. */
  const ended: { refusal: BlindStepEnd | null } = { refusal: null };
  const budget = callBudget(deps);
  const { actor, admission } = deps;
  const analytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    feature: FEATURE,
    modelTask: BLIND_TEST_MODEL_TASK,
    orgAIConfig: deps.orgAIConfig,
    modelTier: admission.modelTier,
    properties: {
      organization_id: actor.organizationId,
      workspace_id: actor.workspaceId,
    },
    traceId: Bun.randomUUIDv7(),
    usageMetering: {
      actionType: BLIND_TEST_USAGE_ACTION,
      organizationId: actor.organizationId,
      safeDb: actor.writeSafeDb,
      serviceTier: SERVICE_TIER,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
    },
  });
  const generated = await Result.tryPromise({
    try: async () =>
      readUnsourcedArtefact(
        (
          await generateArtefact({
            generator: "apps/api/src/lib/skill-blind-tests/model.ts",
            sources: NO_DECISION_SOURCES,
            generate: async () =>
              await generateTanStackObjectForTask({
                userId: admission.userId,
                dataClass: "customer",
                task: BLIND_TEST_MODEL_TASK,
                orgAIConfig: deps.orgAIConfig,
                managedAIResidency: deps.managedAIResidency,
                organizationId: actor.organizationId,
                admission,
                analytics,
                caching: resolveCaching({
                  promptCachingEnabled: false,
                  task: BLIND_TEST_MODEL_TASK,
                  scopeKey: null,
                }),
                serviceTier: SERVICE_TIER,
                tenantWorkspaceIds: [actor.workspaceId],
                system,
                messages: [
                  { role: "user", content },
                ] satisfies DocumentMessages,
                abortSignal: deps.abortSignal,
                deadlineMs: CALL_TIMEOUT_MS,
                outputTokenBudget: comparisonOutputBudget(
                  () => promptTokens + answeredTokens,
                ),
                outputSchema,
                resolveTextModel: deps.resolveTextModel,
                beforeEachDispatch: async (request) => {
                  const outputLimit = outputLimitOf(request);
                  const reserved = await budget.reserve({
                    promptTokens: promptTokens + writtenTokens,
                    outputLimit,
                  });
                  if (Result.isError(reserved)) {
                    ended.refusal = reserved.error;
                  }
                  writtenTokens += outputLimit;
                  return reserved;
                },
                middleware: [
                  {
                    name: "skill-blind-test-tokens",
                    onUsage: async (
                      _ctx,
                      { completionTokens, totalTokens },
                    ) => {
                      answeredTokens += completionTokens;
                      await budget.settle(totalTokens);
                    },
                  },
                ],
              }),
          })
        ).unwrap("A blind test cites no decisions, so its sources always fit"),
      ),
    catch: (cause) => cause,
  });
  if (ended.refusal !== null) {
    return Result.err(ended.refusal);
  }
  if (Result.isError(generated)) {
    analytics.captureError(generated.error);
    return Result.err("answer_failed");
  }
  return Result.ok(generated.value);
};

export const listOutcomePoints = async (
  outcome: string,
  deps: BlindTestModelDeps,
): Promise<Result<SkillBlindTestPoint[], BlindStepEnd>> => {
  const listed = await generateStep(
    {
      system: LIST_POINTS_PROMPT,
      content: outcomeText(outcome),
      outputSchema: listedPointsSchema,
    },
    deps,
  );
  if (Result.isError(listed)) {
    return Result.err(listed.error);
  }
  const points = settlePoints(listed.value, outcome);
  return points.length === 0 ? Result.err("no_points") : Result.ok(points);
};

/** The skill's files up to the reading limit, whole files only. */
const readSkill = ({ files }: FrozenSkill): SkillReading => {
  const read: SkillFileText[] = [];
  let chars = 0;
  for (const file of files) {
    if (chars + file.content.length <= SKILL_READING_CHARS) {
      read.push(file);
      chars += file.content.length;
    }
  }
  return { files: read, complete: read.length === files.length };
};

type MatchAnswersArgs = {
  outcome: string;
  points: readonly SkillBlindTestPoint[];
  skillAnswer: StoredAnswer;
  plainAnswer: StoredAnswer | null;
  random: () => number;
};

/** What each answer says on each point of the outcome. */
export const matchAnswers = async (
  { outcome, plainAnswer, points, random, skillAnswer }: MatchAnswersArgs,
  deps: BlindTestModelDeps,
): Promise<Result<SkillBlindTestComparison, BlindStepEnd>> => {
  const answers = labelAnswers(
    { withSkill: skillAnswer.text, withoutSkill: plainAnswer?.text ?? null },
    random,
  );
  const matched = await generateStep(
    {
      system: MATCHING_PROMPT,
      content: matchingText({ answers, outcome, points }),
      outputSchema: matchingSchema,
    },
    deps,
  );
  return matched.map((matching) =>
    settleMatching({ answers, matching, outcome, points }),
  );
};

type ExplainMissesArgs = {
  comparison: SkillBlindTestComparison;
  documents: readonly string[];
  skill: FrozenSkill;
  skillAnswer: StoredAnswer;
};

/**
 * Why the skill missed what it missed. The comparison stands on its own, so a
 * failed search leaves the causes out and says so; only the end of the test
 * itself is an error.
 */
export const explainMisses = async (
  { comparison, documents, skill, skillAnswer }: ExplainMissesArgs,
  deps: BlindTestModelDeps,
): Promise<Result<SkillBlindTestComparison, BlindStepEnd>> => {
  const missed = pointsNeedingCause(comparison).map(({ point }) => point);
  if (missed.length === 0) {
    return Result.ok(comparison);
  }
  const reading = readSkill(skill);
  const causes = await generateStep(
    {
      system: CAUSES_PROMPT,
      content: causesText({ documents, files: reading.files, points: missed }),
      outputSchema: causesSchema,
    },
    deps,
  );
  if (Result.isError(causes)) {
    return causes.error === "answer_failed" || causes.error === "token_limit"
      ? Result.ok(withoutCauses(comparison))
      : Result.err(causes.error);
  }
  return Result.ok(
    settleCauses({
      causes: causes.value,
      comparison,
      documents,
      filesOpened: skillAnswer.filesOpened,
      skill: reading,
    }),
  );
};
