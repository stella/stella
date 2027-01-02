import { maxIterations } from "@tanstack/ai";
/**
 * Model-backed generator for AI-fillable template fields (FieldMeta.aiPrompt).
 *
 * Kept separate from the pure `resolveAiFields` (which must stay free of any
 * model/provider dependency) and shared by every fill boundary — the chat
 * `fill_template` tool and the web fill + preview routes — so an AI placeholder
 * like "the scope of this power of attorney" is drafted identically wherever a
 * template is filled. Returns `undefined` when the org has no usable AI config,
 * so callers leave AI fields unfilled rather than erroring.
 */
import type { ModelMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import type { AiConditionDecider } from "@stll/docx-engine/resolve-ai-conditions";

import type { OrgAIConfig } from "@/api/lib/ai-config";
import { resolveCaching } from "@/api/lib/ai-config";
import { recordedReason } from "@/api/lib/ai-execution/action-place";
import {
  type ComputerRequest,
  generateCustomerObject,
  generateCustomerText,
} from "@/api/lib/ai-execution/customer-completion";
import type { MemberCalls } from "@/api/lib/ai-execution/member-action";
import type { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import {
  type ChatToolMap,
  chatToolMapToArray,
} from "@/api/lib/chat/chat-tool-types";
import {
  guardModelMessages,
  redactModelSystemPrompt,
} from "@/api/lib/chat/model-ingress-guard";
import type {
  GuardedModelMessages,
  GuardedSystemPrompt,
} from "@/api/lib/chat/model-ingress-guard";
import type { AiOccurrenceAdapter } from "@/api/lib/docx/adapt-ai-fields";
import {
  CONDITION_DECISION_ID,
  CONDITION_QUESTION,
  conditionPlace,
  conditionState,
} from "@/api/lib/docx/ai-condition-question";
import {
  applyLinkedSkills,
  maybeSkillTools,
  prepareConditionSkills,
  promptWithLinkedSkills,
  SKILL_CATALOG_LOAD_SINK,
  SKILL_REF_GENERATOR_GUIDANCE,
  type TemplateSkillSource,
} from "@/api/lib/docx/ai-skill-tools";
import { AI_FIELD_GENERATION_FAILURE_MESSAGE } from "@/api/lib/docx/resolve-ai-fields";
import type {
  AiFieldDraft,
  AiFieldGenerator,
} from "@/api/lib/docx/resolve-ai-fields";
import type { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import {
  abortControllerFromSignal,
  collectTanStackTextRun,
  generateTanStackChatObject,
  mergeGenerationOptions,
  resolveTanStackTextModel,
  systemPromptsPatch,
  textAdapterWithNormalizedStops,
} from "@/api/lib/tanstack-ai-generate";
import type { TanStackTextRun } from "@/api/lib/tanstack-ai-generate";
import { hasTanStackInstanceProvider } from "@/api/lib/tanstack-ai-models";
import { decide } from "@/api/lib/workflow/decisions/decide";
import { hasInstanceDecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";

/**
 * Usage-metering + analytics callbacks wired into every nested fill
 * generation. Optional so callers that cannot supply metering context
 * (or do not need it) keep working; when present, the analytics
 * middleware records a consumption ledger row per model step and
 * `captureError` reports a swallowed model failure.
 */
type AiFieldAnalytics = ReturnType<typeof createTanStackAIAnalyticsCallbacks>;

const AI_FIELD_TIMEOUT_MS = 20_000;
// One step to (optionally) call load-skill, one to draft the value. Bounded so
// a skill-referencing prompt cannot loop the model indefinitely.
const SKILL_TOOL_MAX_STEPS = 4;

/**
 * Output ceilings are sized from the work asked for, never from a flat
 * constant.
 *
 * Tokens per character is not a language-independent constant: the
 * tokenizers behind this catalogue split diacritic-heavy inflected text
 * (Polish, Czech, Lithuanian) and non-Latin scripts into far shorter pieces
 * than English, so a ceiling that comfortably fits an English paragraph cuts
 * the same paragraph in Polish mid-word. One token per expected character is
 * the pessimistic end of that range, and a run that reaches the ceiling
 * anyway is retried once at {@link OUTPUT_CEILING_RETRY_FACTOR} times the
 * budget rather than returned truncated.
 */
const OUTPUT_PROMPT_OVERHEAD_TOKENS = 200;
const OUTPUT_TOKENS_PER_EXPECTED_CHAR = 1;
const OUTPUT_CEILING_RETRY_FACTOR = 2;
/** Ceiling on any single generation, so a large or hostile manifest cannot
 *  turn one fill into an unbounded model spend. */
const OUTPUT_MAX_TOKENS = 8000;

/** Value length assumed for a field whose manifest declares no maxLength:
 *  a drafted clause or scope paragraph, not a one-line answer. */
const AI_FIELD_DEFAULT_EXPECTED_CHARS = 1500;

const outputTokenBudget = (expectedChars: number): number =>
  Math.min(
    OUTPUT_MAX_TOKENS,
    OUTPUT_PROMPT_OVERHEAD_TOKENS +
      Math.ceil(expectedChars * OUTPUT_TOKENS_PER_EXPECTED_CHAR),
  );

const retryTokenBudget = (budget: number): number =>
  Math.min(OUTPUT_MAX_TOKENS, budget * OUTPUT_CEILING_RETRY_FACTOR);

const hitOutputCeiling = ({ finish }: TanStackTextRun): boolean =>
  finish.kind === "finished" && finish.reason === "length";

/**
 * Grade one drafted field value. A run that stopped at the output ceiling, was
 * filtered, ended on an unresolved tool call, or closed without reporting a
 * finish did not produce a field value, whatever text arrived with it: writing
 * that text is how a scope clause reaches a signed instrument ending mid-word.
 */
const draftFromRun = ({ finish, text }: TanStackTextRun): AiFieldDraft => {
  const trimmed = text.trim();
  if (finish.kind === "unfinished") {
    return {
      type: "failed",
      reason: "interrupted",
      message: "The model stopped before it finished this field.",
    };
  }
  switch (finish.reason) {
    case "stop":
      return trimmed === ""
        ? {
            type: "failed",
            reason: "empty",
            message: "The model returned no text for this field.",
          }
        : { type: "drafted", value: trimmed };
    case "length":
      return {
        type: "failed",
        reason: "truncated",
        message:
          "The model reached its output limit before finishing this field.",
      };
    case "content_filter":
      return {
        type: "failed",
        reason: "generation-failed",
        message: "The model stopped this field on a content filter.",
      };
    case "tool_calls":
      return {
        type: "failed",
        reason: "interrupted",
        message: "The model ended this field on an unanswered tool call.",
      };
    case null:
      // No reason reported: the text is all there is to go on, so a non-empty
      // answer is taken at face value rather than discarded.
      return trimmed === ""
        ? {
            type: "failed",
            reason: "empty",
            message: "The model returned no text for this field.",
          }
        : { type: "drafted", value: trimmed };
    default:
      finish.reason satisfies never;
      return panic(`Unhandled finish reason: ${String(finish.reason)}`);
  }
};

const boundedAiSignal = (
  timeoutMs: number,
  operationSignal: AbortSignal | undefined,
): AbortSignal => {
  const perCallSignal = AbortSignal.timeout(timeoutMs);
  return operationSignal === undefined
    ? perCallSignal
    : AbortSignal.any([operationSignal, perCallSignal]);
};

const requestForComputer = async (
  options: Parameters<typeof promptWithLinkedSkills>[0],
): Promise<Result<ComputerRequest, Error>> => {
  const asked = await promptWithLinkedSkills(options);
  return asked.map(({ prompt, system }) => ({
    system,
    messages: [{ role: "user", content: prompt }],
  }));
};

/** What a field is named with that its fill had no time left for. */
const FIELD_NOT_REACHED = {
  type: "failed",
  reason: "interrupted",
  message: AI_FIELD_GENERATION_FAILURE_MESSAGE,
  code: AI_FAILURE_CODES.deadline_exceeded,
} as const satisfies AiFieldDraft;

/** Whether a refused condition found nothing to ask, or a computer that failed. */
const undecidedReasonOf = ({
  reason,
}: ActionUnavailableError): "failed" | "no-backend" => {
  switch (reason.type) {
    case "barred":
    case "no_desktop_path":
    case "no_acting_member":
    case "not_text":
    case "organization_off":
    case "feature_off":
    case "not_connected":
    case "needs_login":
    case "harness_unavailable":
      return "no-backend";
    case "policy_unreadable":
    case "computers_unreadable":
    case "busy":
    case "limited":
    case "went_away":
    case "not_reached":
    case "lost":
    case "stopped_by_member":
    case "failed":
    case "too_large":
    case "disk_full":
    case "timed_out":
    case "invalid_answer":
      return "failed";
    default:
      reason satisfies never;
      return panic("Unknown reason of a refused action");
  }
};

/**
 * Shared TanStack `chat()` setup for the one-shot field generators: resolves the
 * fast-role model, disables prompt caching (these calls are not cache-shared),
 * threads analytics middleware, and attaches the optional skill tool loop. Skill
 * refs need the agentic loop (load-skill then draft), so these calls go through
 * `chat()` directly rather than the tool-free `generateTanStack*ForTask` helpers.
 */
type FieldChatInput = {
  abortSignal: AbortSignal;
  aiAnalytics: AiFieldAnalytics;
  maxOutputTokens: number;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  prompt: string;
  skillTools: ChatToolMap | undefined;
  system: string | undefined;
  resolveTextModel: typeof resolveTanStackTextModel;
  /**
   * Tenant set for the model-ingress guard. Field prompts carry document text
   * and stored values, so a hit is redacted and reported, never fatal.
   */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
};

type ResolvedFieldChat = {
  abortController: AbortController;
  caching: ReturnType<typeof resolveCaching>;
  messages: GuardedModelMessages<ModelMessage[]>;
  model: Awaited<ReturnType<typeof resolveTanStackTextModel>>;
  system: GuardedSystemPrompt | undefined;
};

/** These calls share no prefix worth keeping. */
const fieldCaching = (organizationId: SafeId<"organization">) =>
  resolveCaching({
    promptCachingEnabled: false,
    task: "short-text",
    scopeKey: organizationId,
  });

const resolveFieldChat = async ({
  abortSignal,
  orgAIConfig,
  managedAIResidency,
  organizationId,
  admission,
  prompt,
  resolveTextModel,
  system,
  tenantWorkspaceIds,
}: FieldChatInput): Promise<ResolvedFieldChat> => ({
  abortController: abortControllerFromSignal(abortSignal),
  caching: fieldCaching(organizationId),
  messages: guardModelMessages({
    messages: [{ role: "user", content: prompt }],
    workspaceIds: tenantWorkspaceIds,
  }),
  model: await resolveTextModel({
    userId: admission.userId,
    dataClass: "customer",
    task: "short-text",
    orgAIConfig,
    managedAIResidency,
    organizationId,
    admission,
  }),
  system:
    system === undefined
      ? undefined
      : redactModelSystemPrompt({ system, workspaceIds: tenantWorkspaceIds }),
});

const generateFieldText = async (
  input: FieldChatInput,
): Promise<TanStackTextRun> => {
  const { abortController, caching, messages, model, system } =
    await resolveFieldChat(input);
  return await collectTanStackTextRun({
    threadId: Bun.randomUUIDv7(),
    userId: input.admission.userId,
    admission: input.admission,
    model,
    adapter: textAdapterWithNormalizedStops(model),
    messages,
    abortController,
    ...systemPromptsPatch({ caching, model, system }),
    modelOptions: mergeGenerationOptions({
      caching,
      model,
      maxOutputTokens: input.maxOutputTokens,
      serviceTier: "standard",
      temperature: undefined,
    }),
    analytics: input.aiAnalytics,
    ...(input.skillTools
      ? {
          tools: chatToolMapToArray(input.skillTools),
          agentLoopStrategy: maxIterations(SKILL_TOOL_MAX_STEPS),
        }
      : {}),
  });
};

const generateFieldObject = async <TSchema extends v.GenericSchema>(
  input: FieldChatInput & {
    outputMode?: "generative" | undefined;
    outputSchema: TSchema;
  },
): Promise<v.InferOutput<TSchema>> => {
  const { abortController, caching, messages, model, system } =
    await resolveFieldChat(input);
  return await generateTanStackChatObject({
    threadId: Bun.randomUUIDv7(),
    userId: input.admission.userId,
    admission: input.admission,
    model,
    adapter: model.adapter,
    messages,
    outputSchema: input.outputSchema,
    tenantWorkspaceIds: input.tenantWorkspaceIds,
    abortController,
    ...systemPromptsPatch({ caching, model, system }),
    modelOptions: mergeGenerationOptions({
      caching,
      model,
      maxOutputTokens: input.maxOutputTokens,
      serviceTier: "standard",
      temperature: undefined,
    }),
    analytics: input.aiAnalytics,
    ...(input.skillTools
      ? {
          tools: chatToolMapToArray(input.skillTools),
          agentLoopStrategy: maxIterations(SKILL_TOOL_MAX_STEPS),
        }
      : {}),
  });
};

export const buildAiFieldGenerator = ({
  orgAIConfig,
  managedAIResidency,
  organizationId,
  admission,
  tenantWorkspaceIds,
  skillContext: source,
  aiAnalytics,
  operationSignal,
  resolveTextModel = resolveTanStackTextModel,
  calls,
}: {
  /**
   * The member's calls this generation is one of, on their computer or in the
   * cloud; null for a chat turn's tool, which runs where its turn does.
   */
  calls: MemberCalls | null;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  /** Tenant set for the model-ingress guard on every field generation. */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  /** A session reader inlines the linked methods. Web fills offer skill tools. */
  skillContext: TemplateSkillSource;
  /** When present, model usage is metered and failures are captured. */
  aiAnalytics: AiFieldAnalytics;
  /** Whole-fill cancellation/deadline, composed with each per-call bound. */
  operationSignal?: AbortSignal | undefined;
  /** External model-resolution boundary; supplied by focused integration tests. */
  resolveTextModel?: typeof resolveTanStackTextModel | undefined;
}): AiFieldGenerator | undefined => {
  // Resolve on the member's computer, via org BYOK or the deployment's
  // instance provider; skip (leave AI fields unfilled) only when none can.
  if (calls === null && !orgAIConfig && !hasTanStackInstanceProvider()) {
    return undefined;
  }
  const skillContext = source.type === "member" ? source : undefined;
  // Read each time: the fill can end while one of its fields is written.
  const isOver = () => operationSignal?.aborted === true;
  return async ({
    prompt: instruction,
    values,
    documentText,
    item,
    maxLength,
  }) => {
    if (isOver()) {
      return FIELD_NOT_REACHED;
    }
    const linked = await applyLinkedSkills(instruction, source);
    if (Result.isError(linked)) {
      observeFailure(linked.error, { sink: SKILL_CATALOG_LOAD_SINK });
      return {
        type: "failed",
        reason: "generation-failed",
        message: AI_FIELD_GENERATION_FAILURE_MESSAGE,
      };
    }
    const prompt = linked.value;
    // Injected only for fields that opted in via aiSeesDocument; omitted
    // entirely otherwise so non-opted fields cost the same tokens as before.
    const documentSection =
      documentText !== undefined && documentText.trim() !== ""
        ? `\nDocument:\n${documentText}\n`
        : "";
    // Per-item positional context for array-scoped fields; omitted entirely
    // for top-level fields so their prompt is unchanged.
    const itemSection =
      item !== undefined
        ? `\nThis is item ${String(item.index)} of ${String(item.count)}.\n`
        : "";
    const fieldPrompt = `You are drafting a single field of a legal document. Instruction: ${prompt}
${itemSection}${documentSection}
Known details (JSON):
${JSON.stringify(values)}

Reply with only the text for this field — no preamble, no quotes, no markdown.`;

    const draftInCloud = async (): Promise<AiFieldDraft> => {
      const skillToolsResult = await maybeSkillTools(prompt, skillContext);
      if (Result.isError(skillToolsResult)) {
        observeFailure(skillToolsResult.error, {
          sink: SKILL_CATALOG_LOAD_SINK,
        });
        return {
          type: "failed",
          reason: "generation-failed",
          message: AI_FIELD_GENERATION_FAILURE_MESSAGE,
        };
      }
      const skillTools = skillToolsResult.value;
      const request = {
        aiAnalytics,
        orgAIConfig,
        managedAIResidency,
        organizationId,
        admission,
        prompt: fieldPrompt,
        skillTools,
        resolveTextModel,
        system: skillTools ? SKILL_REF_GENERATOR_GUIDANCE : undefined,
        tenantWorkspaceIds,
      };
      const budget = outputTokenBudget(
        maxLength ?? AI_FIELD_DEFAULT_EXPECTED_CHARS,
      );
      const first = await generateFieldText({
        ...request,
        abortSignal: boundedAiSignal(AI_FIELD_TIMEOUT_MS, operationSignal),
        maxOutputTokens: budget,
      });
      // One retry at a wider ceiling: the sized budget is an estimate over an
      // unknown language and tokenizer, and a value the model wanted to write
      // longer is worth a second call. A second ceiling hit is reported, not
      // written.
      const run = hitOutputCeiling(first)
        ? await generateFieldText({
            ...request,
            abortSignal: boundedAiSignal(AI_FIELD_TIMEOUT_MS, operationSignal),
            maxOutputTokens: retryTokenBudget(budget),
          })
        : first;
      return draftFromRun(run);
    };

    try {
      if (calls === null) {
        return await draftInCloud();
      }
      // The cloud's own draft also says why it failed, which its text cannot.
      const cloud: { draft: AiFieldDraft | null } = { draft: null };
      const written = await calls.run({
        signal: operationSignal,
        call: async ({ deadlineMs, deps, place }) =>
          Result.ok(
            await generateCustomerText(
              {
                ...place,
                userId: admission.userId,
                admission,
                dataClass: "customer",
                task: "short-text",
                orgAIConfig,
                managedAIResidency,
                organizationId,
                tenantWorkspaceIds,
                analytics: aiAnalytics,
                caching: fieldCaching(organizationId),
                finishPolicy: "require-complete",
                serviceTier: "standard",
                abortSignal: operationSignal,
                deadlineMs,
                prompt: fieldPrompt,
                onComputer: async () =>
                  await requestForComputer({
                    instruction: prompt,
                    prompt: fieldPrompt,
                    skillContext,
                    system: undefined,
                  }),
              },
              {
                generateText: async () => {
                  cloud.draft = await draftInCloud();
                  return cloud.draft.type === "drafted"
                    ? cloud.draft.value
                    : "";
                },
                ...deps,
              },
            ),
          ),
      });
      if (Result.isError(written)) {
        return {
          type: "failed",
          reason: "generation-failed",
          message: written.error.message,
          code: written.error.code,
        };
      }
      return (
        cloud.draft ??
        draftFromRun({
          text: written.value.text,
          finish: { kind: "finished", reason: "stop" },
        })
      );
    } catch (error) {
      if (isOver()) {
        return FIELD_NOT_REACHED;
      }
      aiAnalytics.captureError(error);
      return {
        type: "failed",
        reason: "generation-failed",
        message: AI_FIELD_GENERATION_FAILURE_MESSAGE,
      };
    }
  };
};

const AI_CONDITION_TIMEOUT_MS = 20_000;
const AI_CONDITION_MAX_TOKENS = 800;

/**
 * Model-backed decider for AI-decided boolean fields (a boolean FieldMeta with
 * an aiPrompt). Returns `undefined` when the org has no usable AI config or the
 * model fails, so callers leave the condition unset — the referencing
 * `{% if %}` is then falsy and its block is excluded (the correct default).
 *
 * A settled condition names the tier that settled it, and the decision model's
 * answer carries the probability it chose the side with, so the fill can report
 * a gated block's decision rather than only its effect.
 */
export const buildAiConditionDecider = ({
  orgAIConfig,
  managedAIResidency,
  organizationId,
  admission,
  tenantWorkspaceIds,
  skillContext: source,
  aiAnalytics,
  operationSignal,
  resolveTextModel = resolveTanStackTextModel,
  decisionModel,
  calls,
}: {
  /**
   * The member's calls this generation is one of, on their computer or in the
   * cloud; null for a chat turn's tool, which runs where its turn does.
   */
  calls: MemberCalls | null;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  /** Tenant set for the model-ingress guard on every field generation. */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  /** A session reader inlines the linked methods. Web fills offer skill tools. */
  skillContext: TemplateSkillSource;
  /** When present, model usage is metered and failures are captured. */
  aiAnalytics: AiFieldAnalytics;
  /** Whole-fill cancellation/deadline, composed with each per-call bound. */
  operationSignal?: AbortSignal | undefined;
  /** External model-resolution boundary; supplied by focused integration tests. */
  resolveTextModel?: typeof resolveTanStackTextModel | undefined;
  /** The decision model; the org's when omitted, null for none. Supplied by tests. */
  decisionModel?: DecisionModel | null | undefined;
}): AiConditionDecider | undefined => {
  // Resolve via org BYOK, an instance text provider, or the instance decision
  // model; skip only when none can supply the condition's model.
  if (
    calls === null &&
    !orgAIConfig &&
    !hasTanStackInstanceProvider() &&
    !hasInstanceDecisionModel("customer")
  ) {
    return undefined;
  }
  const skillContext = source.type === "member" ? source : undefined;
  // Read each time: the fill can end while a condition is decided.
  const isOver = () => operationSignal?.aborted === true;
  return async ({ prompt: instruction, values }) => {
    if (isOver()) {
      return { decidedBy: "undecided", reason: "failed" };
    }
    try {
      const linked = await applyLinkedSkills(instruction, source);
      if (Result.isError(linked)) {
        observeFailure(linked.error, { sink: SKILL_CATALOG_LOAD_SINK });
        return { decidedBy: "undecided", reason: "failed" };
      }
      const prompt = linked.value;
      const skillToolsResult = await prepareConditionSkills(
        prompt,
        skillContext,
      );
      if (Result.isError(skillToolsResult)) {
        observeFailure(skillToolsResult.error, {
          sink: SKILL_CATALOG_LOAD_SINK,
        });
        return { decidedBy: "undecided", reason: "failed" };
      }
      const skills = skillToolsResult.value;
      const conditionPrompt = `You are deciding one yes/no condition of a legal document. Question: ${prompt}\n\nKnown details (JSON):\n${JSON.stringify(values)}`;
      const question = {
        dataClass: "customer" as const,
        id: CONDITION_DECISION_ID,
        orgAIConfig,
        state: conditionState({ prompt, values }),
        question: { ...CONDITION_QUESTION, ...skills.question },
        abortSignal: operationSignal,
        timeoutMs: AI_CONDITION_TIMEOUT_MS,
        client: decisionModel,
        usageMetering: aiAnalytics.usageMetering
          ? { ...aiAnalytics.usageMetering, callId: Bun.randomUUIDv7() }
          : ("no_organization" as const),
      };
      const generation = {
        userId: admission.userId,
        dataClass: "customer" as const,
        task: "classify" as const,
        serviceTier: "standard" as const,
        orgAIConfig,
        managedAIResidency,
        organizationId,
        admission,
        tenantWorkspaceIds,
        analytics: aiAnalytics,
        maxOutputTokens: AI_CONDITION_MAX_TOKENS,
        abortSignal: operationSignal,
        deadlineMs: AI_CONDITION_TIMEOUT_MS,
        caching: resolveCaching({
          promptCachingEnabled: false,
          task: "classify",
          scopeKey: organizationId,
        }),
        prompt: conditionPrompt,
        resolveTextModel,
        ...skills.generation,
      };
      const answered =
        calls === null
          ? Result.ok(
              await decide({
                ...question,
                generation: {
                  ...generation,
                  completion: CONDITION_DECISION_ID,
                },
              }),
            )
          : await calls.run({
              signal: operationSignal,
              call: async ({
                cloudAnswers,
                computerSide,
                deadlineMs,
                deps,
                place,
              }) => {
                const side = await computerSide();
                const onComputer = conditionPlace(side) === "computer";
                const decision = await decide({
                  ...question,
                  // The decision model is a cloud service as well: it is asked
                  // only once no computer takes the condition.
                  client: onComputer ? null : decisionModel,
                  generation: {
                    ...generation,
                    ...(cloudAnswers && !onComputer ? {} : { deadlineMs }),
                    completion: {
                      ...deps,
                      ...place,
                      onComputer: async () =>
                        await promptWithLinkedSkills({
                          instruction: prompt,
                          prompt: conditionPrompt,
                          skillContext,
                          system: undefined,
                        }),
                    },
                  },
                });
                if (
                  side.type === "gap" &&
                  Result.isOk(decision) &&
                  decision.value.state === "decided" &&
                  decision.value.source === "decision-model"
                ) {
                  // The owner records its own answers; this one came first.
                  deps.session.record({
                    target: "cloud",
                    actionKind: admission.actionKind,
                    model:
                      decision.value.model ??
                      panic("A decided condition names its model"),
                    fallbackReason: recordedReason(side.gap),
                  });
                }
                return decision;
              },
            });
      if (Result.isError(answered)) {
        return {
          decidedBy: "undecided",
          reason: undecidedReasonOf(answered.error),
        };
      }
      const decided = answered.value;
      if (decided.state === "undecided") {
        return { decidedBy: "undecided", reason: decided.reason };
      }
      const value = decided.answer.noul > 0.5;
      return decided.source === "decision-model"
        ? {
            decidedBy: "decision_model",
            value,
            probability: value ? decided.probability : 1 - decided.probability,
          }
        : { decidedBy: "generative_model", value };
    } catch (error) {
      if (!isOver()) {
        aiAnalytics.captureError(error);
      }
      return { decidedBy: "undecided", reason: "failed" };
    }
  };
};

const AI_ADAPT_TIMEOUT_MS = 30_000;

/**
 * One adaptation call returns a rendering per occurrence, so its ceiling
 * scales with the occurrence count: a fixed budget silently truncated the
 * JSON of a field that appears many times, and a cut response yields no
 * renderings at all. A rendering can also run several times the stub's length
 * (a two-word stub becomes a declined clause), with a floor so a very short
 * stub still gets room.
 */
const ADAPT_RENDERING_GROWTH_FACTOR = 4;
const ADAPT_MIN_RENDERING_CHARS = 80;

const adaptTokenBudget = ({
  occurrenceCount,
  stubLength,
}: {
  occurrenceCount: number;
  stubLength: number;
}): number =>
  outputTokenBudget(
    occurrenceCount *
      Math.max(
        stubLength * ADAPT_RENDERING_GROWTH_FACTOR,
        ADAPT_MIN_RENDERING_CHARS,
      ),
  );

// strictObject (no optional members): OpenAI strict structured output rejects
// plain objects and optional properties.
/** Read by the structured-output role contract test. @public */
export const occurrenceRenderingsSchema = v.strictObject({
  renderings: v.array(v.string()),
});

const ADAPT_SYSTEM_PROMPT =
  "You adapt one field value of a legal document so it reads naturally at " +
  "each place it appears. Match the document's language and grammar: in " +
  "inflected languages adjust case, declension, and surrounding phrasing " +
  '(e.g. "czech law" may become "according to the laws of the Czech ' +
  'Republic"). Never add or change facts.';

const buildAdaptPrompt = (
  {
    stub,
    fieldPath,
    label,
    prompt,
    occurrences,
  }: Parameters<AiOccurrenceAdapter>[0],
  documentLanguages: readonly string[],
): string => {
  const fieldLine = label ? `${fieldPath} (${label})` : fieldPath;
  const guidance = prompt ? `Field instruction: ${prompt}\n` : "";
  const languagesLine =
    documentLanguages.length > 0
      ? `Document languages: ${documentLanguages.join(", ")}\n`
      : "";
  const contexts = occurrences
    .map(
      (occurrence, index) =>
        `Occurrence ${String(index + 1)}:\n${occurrence.context}`,
    )
    .join("\n\n");
  return `Field: ${fieldLine}
${guidance}${languagesLine}Value to adapt: ${stub}

Each occurrence below shows the surrounding document text with the {{${fieldPath}}} marker where the value goes. Return exactly ${String(occurrences.length)} renderings, in order — rendering N replaces the marker in occurrence N. Each rendering is the replacement text only: no quotes, no markdown, no surrounding sentence.

${contexts}`;
};

/**
 * Model-backed occurrence adapter for AI-adapted fields (FieldMeta.aiAdapt).
 * Returns `undefined` when the org has no usable AI config or the model
 * fails, so the fill falls back to the plain stub substitution.
 */
export const buildAiOccurrenceAdapter = ({
  orgAIConfig,
  managedAIResidency,
  organizationId,
  admission,
  tenantWorkspaceIds,
  documentLanguages = [],
  skillContext: source,
  aiAnalytics,
  operationSignal,
  resolveTextModel = resolveTanStackTextModel,
  calls,
}: {
  /**
   * The member's calls this generation is one of, on their computer or in the
   * cloud; null for a chat turn's tool, which runs where its turn does.
   */
  calls: MemberCalls | null;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  /** Tenant set for the model-ingress guard on every field generation. */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  /** Template-level BCP-47 tags (primary first); when present the model
   *  is told which languages the document uses, which improves
   *  inflection in bilingual templates. */
  documentLanguages?: readonly string[];
  /** A session reader inlines the linked methods. Web fills offer skill tools. */
  skillContext: TemplateSkillSource;
  /** When present, model usage is metered and failures are captured. */
  aiAnalytics: AiFieldAnalytics;
  /** Whole-fill cancellation/deadline, composed with each per-call bound. */
  operationSignal?: AbortSignal | undefined;
  /** External model-resolution boundary; supplied by focused integration tests. */
  resolveTextModel?: typeof resolveTanStackTextModel | undefined;
}): AiOccurrenceAdapter | undefined => {
  // Resolve on the member's computer, via org BYOK or the deployment's
  // instance provider; skip (leave AI fields unfilled) only when none can.
  if (calls === null && !orgAIConfig && !hasTanStackInstanceProvider()) {
    return undefined;
  }
  const skillContext = source.type === "member" ? source : undefined;
  // Read each time: the fill can end while an occurrence is adapted.
  const isOver = () => operationSignal?.aborted === true;
  return async (original) => {
    if (isOver()) {
      return { type: "failed" };
    }
    const linked = await applyLinkedSkills(original.prompt ?? "", source);
    if (Result.isError(linked)) {
      observeFailure(linked.error, { sink: SKILL_CATALOG_LOAD_SINK });
      return { type: "failed" };
    }
    const instruction = linked.value;
    const input =
      original.prompt === undefined
        ? original
        : { ...original, prompt: instruction };
    const adaptPrompt = buildAdaptPrompt(input, documentLanguages);
    try {
      const skillToolsResult = await maybeSkillTools(instruction, skillContext);
      if (Result.isError(skillToolsResult)) {
        observeFailure(skillToolsResult.error, {
          sink: SKILL_CATALOG_LOAD_SINK,
        });
        return { type: "failed" };
      }
      const skillTools = skillToolsResult.value;
      const adaptInCloud = async () =>
        await generateFieldObject({
          abortSignal: boundedAiSignal(AI_ADAPT_TIMEOUT_MS, operationSignal),
          aiAnalytics,
          maxOutputTokens: adaptTokenBudget({
            occurrenceCount: input.occurrences.length,
            stubLength: input.stub.length,
          }),
          orgAIConfig,
          managedAIResidency,
          organizationId,
          admission,
          outputSchema: occurrenceRenderingsSchema,
          prompt: adaptPrompt,
          skillTools,
          resolveTextModel,
          system: skillTools
            ? `${ADAPT_SYSTEM_PROMPT} ${SKILL_REF_GENERATOR_GUIDANCE}`
            : ADAPT_SYSTEM_PROMPT,
          tenantWorkspaceIds,
        });
      const adapted =
        calls === null
          ? Result.ok(await adaptInCloud())
          : await calls.run({
              signal: operationSignal,
              call: async ({ deadlineMs, deps, place }) =>
                Result.ok(
                  (
                    await generateCustomerObject(
                      {
                        ...place,
                        userId: admission.userId,
                        admission,
                        dataClass: "customer",
                        task: "short-text",
                        orgAIConfig,
                        managedAIResidency,
                        organizationId,
                        tenantWorkspaceIds,
                        analytics: aiAnalytics,
                        caching: fieldCaching(organizationId),
                        serviceTier: "standard",
                        abortSignal: operationSignal,
                        deadlineMs,
                        system: ADAPT_SYSTEM_PROMPT,
                        prompt: adaptPrompt,
                        outputSchema: occurrenceRenderingsSchema,
                        onComputer: async () =>
                          await requestForComputer({
                            instruction,
                            prompt: adaptPrompt,
                            skillContext,
                            system: ADAPT_SYSTEM_PROMPT,
                          }),
                      },
                      {
                        generateObject: async (options) =>
                          v.parse(options.outputSchema, await adaptInCloud()),
                        ...deps,
                      },
                    )
                  ).object,
                ),
            });
      if (Result.isError(adapted)) {
        const { code, message } = adapted.error;
        return { type: "failed", message, code };
      }
      const { renderings } = adapted.value;
      if (renderings.length !== input.occurrences.length) {
        return { type: "failed" };
      }
      const trimmed = renderings.map((rendering) => rendering.trim());
      return trimmed.some((rendering) => rendering.length === 0)
        ? { type: "failed" }
        : { type: "adapted", renderings: trimmed };
    } catch (error) {
      if (!isOver()) {
        aiAnalytics.captureError(error);
      }
      return { type: "failed" };
    }
  };
};
