import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";

import type { ModelTask, ReasoningEffort } from "@stll/ai-catalog";
import {
  type SpawnSubagentsInput,
  spawnSubagentsInputSchema,
  spawnSubagentsOutputSchema,
  type SpawnSubagentsResult,
  startEffortOf,
  SUBAGENT_ACTION,
  SUBAGENT_EFFORT,
  SUBAGENT_RESULT_STATUS,
  type SubagentEffort,
} from "@stll/api-contract/spawn-subagents";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { env } from "@/api/env";
import { createChatTextPart } from "@/api/handlers/chat/chat-message-parts";
import {
  runSubagent,
  SUBAGENT_STEP_ALLOWANCE,
} from "@/api/handlers/chat/subagent-runner";
import type {
  RunSubagentOptions,
  RunSubagentResult,
  SubagentStepAllowance,
} from "@/api/handlers/chat/subagent-runner";
import {
  CHAT_SUBAGENT_RUN_STATUS,
  claimSubagentRun,
  createSubagentReadLedger,
  peekSubagentRuns,
  readableSubagentDocuments,
  rebindSubagentTranscript,
  releaseSubagentRun,
  settleSubagentRun,
  startSubagentRun,
  storedDocumentScopeOf,
} from "@/api/handlers/chat/subagent-runs";
import type {
  ClaimedSubagentRun,
  SettledSubagentRunStatus,
  StoredSubagentDocumentScope,
  SubagentRunModel,
  SubagentRunOwner,
  SubagentRunReads,
} from "@/api/handlers/chat/subagent-runs";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import {
  CHAT_CODE_MODE_SYSTEM_PROMPT,
  CODE_MODE_EXECUTE_TOOL_NAME,
} from "@/api/handlers/chat/tools/execute/chat-code-mode";
import {
  createSubagentParentQuestion,
  frameSubagentQuestion,
} from "@/api/handlers/chat/tools/subagent-ask-parent-tool";
import {
  SUBAGENT_ALL_DOCUMENTS,
  subagentDocumentRefs,
  type SubagentDocumentScope,
} from "@/api/handlers/chat/tools/subagent-document-scope";
import type { SubagentReadSink } from "@/api/handlers/chat/tools/subagent-read-attribution";
import {
  createSubagentProposalBuffer,
  SPAWN_SUBAGENTS_TOOL_NAME,
  type SubagentProposalSink,
  type SubagentWriteProposal,
} from "@/api/handlers/chat/tools/subagent-tool-shared";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { buildOrganizationAIInstructionsPrompt } from "@/api/lib/chat/organization-ai-instructions";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { DOCX_TEXT_INSTRUCTION } from "@/api/lib/docx/text-instruction";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { authorizeOperation } from "@/api/lib/proofs/checked-transaction";
import type { CheckedOperationContext } from "@/api/lib/proofs/checked-transaction";
import {
  type ModelDispatchAdmission,
  requireChatToolModelAdmission,
} from "@/api/lib/rate-limit/model-dispatch-admission";
import { brandRequestedChatSubagentRunId } from "@/api/lib/safe-id-boundaries";
import {
  getTanStackTextModelInfoById,
  getTanStackTextModelInfoForTask,
  isAllowedBYOKModelForTask,
  resolveEffectiveServiceTierForProvider,
} from "@/api/lib/tanstack-ai-models";
import { computeUsageUnitCost } from "@/api/lib/usage/action-weights";
import type { ManagedModelTier } from "@/api/lib/usage/managed-model-tier";
import { assertUsageAvailable } from "@/api/lib/usage/usage-ledger";

// Re-exported for callers that only need the tool name (`send-message.ts`,
// `chat-tools.ts`); the canonical definition lives in `subagent-tool-shared.ts`
// so this module and `subagent-tools.ts` don't have to import each other.
export { SPAWN_SUBAGENTS_TOOL_NAME };

/**
 * Nested delegation is one level deep: a top-level turn (depth 0) may
 * spawn subagents (running at depth 1), but a subagent's own toolset
 * never includes `spawn_subagents` — see `projectToolMapForSubagent`
 * in `subagent-tools.ts`, which strips it unconditionally, and
 * `chat-tools.ts`, which only registers the tool while
 * `delegationDepth < SUBAGENT_DELEGATION_DEPTH_CAP`.
 */
export const SUBAGENT_DELEGATION_DEPTH_CAP = 1;

export const SUBAGENT_FAILED_MESSAGE = "The subagent run failed.";

/**
 * The tool-result text for a run that threw. A curated 4xx `HandlerError`
 * names a refusal the parent model can act on; anything else may carry
 * library or provider text, so it is reported with a fixed message.
 */
const subagentThrownErrorMessage = (error: unknown): string =>
  HandlerError.is(error) && error.status < 500
    ? error.message
    : SUBAGENT_FAILED_MESSAGE;

/** Which model an effort runs on: the fast role, or the parent turn's own. */
const SUBAGENT_MODEL_SOURCE = {
  fast: "fast",
  turn: "turn",
} as const;

type SubagentEffortProfile = {
  model: (typeof SUBAGENT_MODEL_SOURCE)[keyof typeof SUBAGENT_MODEL_SOURCE];
  /** Model steps (provider calls) the run's own tool loop may take. */
  maxSteps: number;
};

/**
 * Every effort's model and step budget. A step is one provider call, so a
 * budget bounds both the run's cost and its tool calls.
 *
 * - `quick` (8): a lookup or one document's read takes a search or listing,
 *   one or two reads and the answer; past that the parent should ask for
 *   `standard`.
 * - `standard` (25): the budget every subagent ran with before efforts
 *   existed, enough for a multi-source research pass on the fast model.
 * - `deep` (50): twice `standard` on the parent's own model, for comparing
 *   several long documents, where each document takes more than one read.
 *
 * Every run stays inside its parent turn's deadline and usage pre-flight.
 */
export const SUBAGENT_EFFORT_PROFILES = {
  [SUBAGENT_EFFORT.quick]: { model: SUBAGENT_MODEL_SOURCE.fast, maxSteps: 8 },
  [SUBAGENT_EFFORT.standard]: {
    model: SUBAGENT_MODEL_SOURCE.fast,
    maxSteps: 25,
  },
  [SUBAGENT_EFFORT.deep]: { model: SUBAGENT_MODEL_SOURCE.turn, maxSteps: 50 },
} as const satisfies Record<SubagentEffort, SubagentEffortProfile>;

/** The model task each model source resolves through. */
const SUBAGENT_MODEL_TASK = {
  [SUBAGENT_MODEL_SOURCE.fast]: "short-text",
  [SUBAGENT_MODEL_SOURCE.turn]: "chat",
} as const satisfies Record<SubagentEffortProfile["model"], ModelTask>;

/**
 * Wall-clock cap applied only when the tool context provides no `abortSignal`
 * (it normally does — the parent `chat()` run threads one through). Without it,
 * the fallback would be a signal that never fires, so a subagent could run
 * unbounded if the parent were ever cancelled with no signal to forward.
 */
const SUBAGENT_FALLBACK_TIMEOUT_MS = 300_000;

type SubagentEntry = SpawnSubagentsInput["subagents"][number];
type ContinueSubagentEntry = Extract<SubagentEntry, { action: "continue" }>;
type StartSubagentEntry = Exclude<SubagentEntry, ContinueSubagentEntry>;

/**
 * The model the parent turn runs on, as `resolveChatTurnModel` selected it;
 * a `deep` subagent resolves the chat role with the same selection.
 */
export type SubagentTurnModel = {
  modelId: string | undefined;
  reasoningEffort: ReasoningEffort | undefined;
};

type BuildSubagentSystemPromptOptions = {
  organizationAIInstructions: string;
  expectedOutput: string | undefined;
  tools: ChatToolMap;
};

type SubagentSystemPrompt = Pick<
  RunSubagentOptions,
  "systemSafe" | "systemUntrusted"
>;

/**
 * Brief on purpose (see Jan's "keep system prompts brief" preference):
 * the subagent gets just enough framing to act autonomously, plus the
 * caller's optional shape hint. The code-mode section is the exception:
 * `execute_typescript` declares its eager reads (`list_matters`) only
 * there, and `discover_tools` lists only the lazy ones, so without it a
 * subagent cannot see how to list matters at all.
 *
 * The framing and catalog are server constants and stay on the safe half;
 * the shape hint is the parent model's own text and crosses the third-party
 * boundary on the untrusted half.
 */
const buildSubagentSystemPrompt = ({
  organizationAIInstructions,
  expectedOutput,
  tools,
}: BuildSubagentSystemPromptOptions): SubagentSystemPrompt => {
  const base =
    "You are a subagent completing one delegated subtask inside stella, a legal workspace. " +
    "You have read tools plus write tools, but no contact with the user. " +
    "When you cannot finish without a decision or fact only the assistant that delegated to you has, call ask_parent with one concise question; otherwise make reasonable assumptions and proceed. " +
    "Any write/mutation you call is queued for user approval and applied only after you finish, not immediately; treat it as proposed, do not retry it, and do not assume it took effect. " +
    `${DOCX_TEXT_INSTRUCTION} ` +
    "Return a concise final result summarizing what you did and the output the caller needs.";
  return {
    systemSafe: tools[CODE_MODE_EXECUTE_TOOL_NAME]
      ? `${base}\n\n${CHAT_CODE_MODE_SYSTEM_PROMPT}`
      : base,
    systemUntrusted: [
      buildOrganizationAIInstructionsPrompt(organizationAIInstructions),
      expectedOutput ? `Return output matching: ${expectedOutput}` : "",
    ]
      .filter((section) => section.length > 0)
      .join("\n\n"),
  };
};

/**
 * Surfaces a subagent's proposed (but unexecuted) writes back to the top-level
 * chat loop as structured text. The parent model re-issues each call itself,
 * where the top-level `needsApproval` mechanism pauses for the user; the
 * subagent never performed the side effect. Kept as text on purpose: no new
 * streaming protocol, and the parent already reads the subagent's result.
 */
const appendProposedWrites = (
  text: string,
  proposals: readonly SubagentWriteProposal[],
): string => {
  if (proposals.length === 0) {
    return text;
  }
  const lines = proposals.map(
    (proposal, index) =>
      `${index + 1}. ${proposal.toolName} ${JSON.stringify(proposal.args)}`,
  );
  const block = [
    "PROPOSED WRITES — the subagent did NOT execute these; they require user approval.",
    "Re-issue each call yourself so the user is asked to approve it (do not treat them as done):",
    ...lines,
  ].join("\n");
  return text ? `${text}\n\n${block}` : block;
};

/** The note a result carries when a continuation lost documents. */
const appendDroppedDocuments = (text: string, dropped: number): string =>
  dropped === 0
    ? text
    : `${text}\n\n${String(dropped)} of this subagent's documents can no longer be opened by the user and were removed from its scope.`;

const documentScopeNote = (
  scope: SubagentDocumentScope,
  refRegistry: Pick<ChatRefRegistry, "toEntityRef">,
): string | null => {
  switch (scope.type) {
    case "all":
      return null;
    case "listed":
      return scope.documents.length === 0
        ? "You may read no matter documents now, only public law."
        : `You may read only these matter documents, plus public law: ${subagentDocumentRefs(scope.documents, refRegistry).join(", ")}.`;
    default:
      scope satisfies never;
      return panic(`Unhandled document scope: ${String(scope)}`);
  }
};

type BuildSubagentUserMessageProps = {
  sections: readonly (string | null | undefined)[];
};

const buildSubagentUserMessage = ({
  sections,
}: BuildSubagentUserMessageProps): ChatMessage => ({
  id: Bun.randomUUIDv7(),
  role: "user",
  parts: [
    createChatTextPart(
      sections
        .filter(
          (section): section is string =>
            section !== null && section !== undefined && section.length > 0,
        )
        .join("\n\n"),
    ),
  ],
});

type SubagentModelInfo = ReturnType<typeof getTanStackTextModelInfoForTask>;

type ResolveValidatedSubagentModelIdArgs = {
  subModel: string | undefined;
  modelInfo: SubagentModelInfo;
  task: ModelTask;
};

/**
 * Validate a model-generated `sub.model` override against what the org is
 * actually entitled to, given the effort's role and its resolved model info.
 * Returns the override only when it is safe to use, else `undefined` (a
 * silent fall back to the role's default). `getTanStackTextModelById` does
 * not allowlist model ids, so without this a prompted override could run an
 * arbitrary, possibly expensive model — under the organization's own key on
 * a platform-key deploy. Provider-qualified overrides (`provider::modelId`)
 * are rejected outright (they can switch which stored key is used); with a
 * real BYOK key the override must be in the curated catalog for the role; on
 * a platform key it must match the role's configured model exactly.
 */
export const resolveValidatedSubagentModelId = ({
  subModel,
  modelInfo,
  task,
}: ResolveValidatedSubagentModelIdArgs): string | undefined => {
  if (!subModel) {
    return undefined;
  }
  if (subModel.includes("::")) {
    return undefined;
  }
  if (modelInfo.keySource === "byok") {
    return isAllowedBYOKModelForTask({
      provider: modelInfo.provider,
      modelId: subModel,
      task,
    })
      ? subModel
      : undefined;
  }
  return subModel === modelInfo.modelId ? subModel : undefined;
};

type SubagentRoleModels = Record<
  SubagentEffortProfile["model"],
  SubagentModelInfo
>;

type BuildSubagentToolsetArgs = {
  proposalSink: SubagentProposalSink;
  documentScope: SubagentDocumentScope;
  /** Records what each executed tool call shows the run's model. */
  reads: SubagentReadSink;
};

type CreateSpawnSubagentsToolProps = {
  organizationAIInstructions?: string | undefined;
  /**
   * Lazily builds the (already depth+1, already projected) subagent toolset.
   * Approval-requiring tools in the projection are non-executing proposal
   * wrappers that record into the supplied sink instead of running the write;
   * the caller drains the buffer after the run to surface proposed writes.
   * A `listed` document scope narrows its reads to those documents.
   */
  buildSubagentToolset: (args: BuildSubagentToolsetArgs) => ChatToolMap;
  /** The parent turn's admission: subagents are steps of the turn. */
  modelAdmission: ModelDispatchAdmission | undefined;
  organizationId: SafeId<"organization">;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  safeDb: SafeDb;
  /**
   * The turn's own handle, for how a run ended: a run that began is recorded
   * also when its member lost the matter meanwhile.
   */
  turnSafeDb: SafeDb;
  userId: SafeId<"user">;
  /** The request's scope workspace, for subagent metering — may be null (global chat). */
  workspaceId: SafeId<"workspace"> | null;
  /** The chat whose runs this tool starts and continues; also the metering sessionId. */
  threadId: SafeId<"chatThread">;
  /** Current delegation depth (0 at top level); subagents run at depth + 1. */
  delegationDepth: number;
  thirdPartyBoundary: ChatThirdPartyBoundary;
  /** The turn's refs: resolves `documentRefs` and rebinds stored transcripts. */
  refRegistry: ChatRefRegistry;
  /** The turn's authorized read set; a listed document must lie inside it. */
  toolWorkspaceIds: readonly SafeId<"workspace">[];
  /** Absent: the chat role's default, as a turn without a selection runs. */
  turnModel?: SubagentTurnModel | undefined;
  dependencies?: SpawnSubagentsDependencies | undefined;
};

/** Where runs are kept: the database, or a test's own record. */
export type SubagentRunStore = {
  start: typeof startSubagentRun;
  peek: typeof peekSubagentRuns;
  claim: typeof claimSubagentRun;
  settle: typeof settleSubagentRun;
  release: typeof releaseSubagentRun;
  readableDocuments: typeof readableSubagentDocuments;
};

type SpawnSubagentsDependencies = {
  assertUsageAvailable: typeof assertUsageAvailable;
  runSubagent: typeof runSubagent;
  runs: SubagentRunStore;
};

const defaultSpawnSubagentsDependencies = {
  assertUsageAvailable,
  runSubagent,
  runs: {
    start: startSubagentRun,
    peek: peekSubagentRuns,
    claim: claimSubagentRun,
    settle: settleSubagentRun,
    release: releaseSubagentRun,
    readableDocuments: readableSubagentDocuments,
  },
} satisfies SpawnSubagentsDependencies;

/**
 * The tool as the model sees it, without its executor: the playbook-builder
 * eval offers this definition with a recording stub so a run that hands its
 * work to subagents is scored on the same name, description, and schema chat
 * registers.
 */
export const SPAWN_SUBAGENTS_TOOL_DEFINITION = toolDefinition({
  name: SPAWN_SUBAGENTS_TOOL_NAME,
  description:
    "Delegate subtasks that do not depend on each other's results to " +
    "parallel subagents, each running its own read/write tool loop and " +
    "reporting back. Prefer this over doing independent work serially; " +
    "not for a single sequential task. A result's runId continues that " +
    "run with its transcript; needs_input means the subagent asks you a " +
    "question.",
  inputSchema: toTanStackToolSchema(spawnSubagentsInputSchema),
  outputSchema: toTanStackToolSchema(spawnSubagentsOutputSchema),
});

const SUBAGENT_BATCH_ALLOWED = "SubagentBatchAllowed";

/**
 * What one model step of a subtask costs, rated as the metering rates it:
 * the action's unit cost on the model the run is dispatched with, nothing on
 * the organization's own key. `refused` is a subtask that cannot run (its
 * model is no longer available, or there is no such run to continue);
 * `unmetered` is every subtask where usage is not enforced.
 */
type SubagentStepPrice =
  | { type: "unmetered" }
  | { type: "priced"; stepUnits: number }
  | { type: "refused"; message: string };

const UNMETERED_SUBAGENT = {
  type: "unmetered",
} as const satisfies SubagentStepPrice;

type PricedSubagent = { entry: SubagentEntry; price: SubagentStepPrice };

type SubagentBatchContext = {
  props: CreateSpawnSubagentsToolProps;
  dependencies: SpawnSubagentsDependencies;
  roleModels: SubagentRoleModels;
  modelTier: ManagedModelTier;
};

/**
 * The organization's balance as the batch read it before starting, which
 * every step of the batch is admitted from (`createSubagentStepLedger`).
 * `unmetered` is a batch none of whose steps is charged.
 */
type SubagentBatchUsage =
  { type: "unmetered" } | { type: "metered"; balanceAtStart: number };

type PricedSubagentBatch = {
  subagents: PricedSubagent[];
  usage: SubagentBatchUsage;
};

type SubagentExecutionInput = SubagentBatchContext & {
  subagents: readonly PricedSubagent[];
  usage: SubagentBatchUsage;
  abortSignal: AbortSignal | undefined;
};

/** A run this turn holds, with what it reads and starts from. */
type PreparedSubagentRun = {
  run: ClaimedSubagentRun;
  documentScope: SubagentDocumentScope;
  /** Listed documents a continuation found its member can no longer open. */
  droppedDocuments: number;
  messages: ChatMessage[];
};

type PreparedSubagent =
  | { type: "ready"; prepared: PreparedSubagentRun }
  | { type: "refused"; message: string };

type CurrentDocumentScope = {
  scope: SubagentDocumentScope;
  /** Listed documents the member can no longer open. */
  dropped: number;
};

/** A listed scope as the member can read it now, and how many it lost. */
const currentDocumentScope = async ({
  props,
  runs,
  stored,
}: {
  props: CreateSpawnSubagentsToolProps;
  runs: SubagentRunStore;
  stored: StoredSubagentDocumentScope;
}): Promise<Result<CurrentDocumentScope, SafeDbError>> => {
  switch (stored.type) {
    case "all":
      return Result.ok({ scope: SUBAGENT_ALL_DOCUMENTS, dropped: 0 });
    case "listed":
      return (
        await runs.readableDocuments({
          safeDb: props.safeDb,
          documentIds: stored.documentIds,
          workspaceIds: props.toolWorkspaceIds,
        })
      ).map((documents) => ({
        scope: { type: "listed", documents } as const,
        dropped: stored.documentIds.length - documents.length,
      }));
    default:
      stored satisfies never;
      return panic(`Unhandled stored document scope: ${String(stored)}`);
  }
};

const ownerOf = (props: CreateSpawnSubagentsToolProps): SubagentRunOwner => ({
  organizationId: props.organizationId,
  threadId: props.threadId,
  userId: props.userId,
});

/** A new run's effort and its validated model override, as it is stored. */
const startRunModel = (
  entry: StartSubagentEntry,
  roleModels: SubagentRoleModels,
): SubagentRunModel => {
  const effort = startEffortOf(entry);
  const { model } = SUBAGENT_EFFORT_PROFILES[effort];
  return {
    effort,
    modelId:
      resolveValidatedSubagentModelId({
        subModel: entry.model,
        modelInfo: roleModels[model],
        task: SUBAGENT_MODEL_TASK[model],
      }) ?? null,
  };
};

/**
 * The model id a run is dispatched with: its stored override, else the
 * parent turn's own model for an effort that runs on it, else none (the
 * effort's role default).
 */
const dispatchModelIdOf = (
  { effort, modelId }: SubagentRunModel,
  turnModel: SubagentTurnModel | undefined,
): string | undefined =>
  modelId ??
  (SUBAGENT_EFFORT_PROFILES[effort].model === SUBAGENT_MODEL_SOURCE.turn
    ? turnModel?.modelId
    : undefined);

/** The parent's answer to a subtask whose model can no longer run. */
export const SUBAGENT_MODEL_UNAVAILABLE_MESSAGE =
  "This subagent's model is no longer available to this organization; start a new subagent instead.";

const USAGE_UNVERIFIED_MESSAGE =
  "Unable to verify usage availability; try again.";

const notFoundMessage = (runId: string) =>
  `No subagent run ${runId} can be continued in this chat; start a new subagent instead.`;

/** One step of a run at its effort and model (`SubagentStepPrice`). */
const subagentStepPrice = ({
  context: { props, roleModels, modelTier },
  run,
}: {
  context: SubagentBatchContext;
  run: SubagentRunModel;
}): SubagentStepPrice => {
  const profile = SUBAGENT_EFFORT_PROFILES[run.effort];
  const task = SUBAGENT_MODEL_TASK[profile.model];
  const dispatchModelId = dispatchModelIdOf(run, props.turnModel);
  // A stored override the organization's configuration no longer admits
  // throws here; that subtask is refused, the rest of the batch still runs.
  const modelInfo =
    dispatchModelId === undefined
      ? Result.ok(roleModels[profile.model])
      : Result.try(() =>
          getTanStackTextModelInfoById(
            dispatchModelId,
            props.orgAIConfig,
            task,
            {
              dataClass: "customer",
              modelTier,
            },
          ),
        );
  if (Result.isError(modelInfo)) {
    return { type: "refused", message: SUBAGENT_MODEL_UNAVAILABLE_MESSAGE };
  }
  return {
    type: "priced",
    stepUnits: computeUsageUnitCost({
      actionType: "subagent",
      serviceTier: resolveEffectiveServiceTierForProvider({
        provider: modelInfo.value.provider,
        region: modelInfo.value.region,
        serviceTier: "standard",
      }),
      isByok: modelInfo.value.keySource === "byok",
    }),
  };
};

/** The run ids a batch continues. */
const continuedRunIds = (
  subagents: SpawnSubagentsInput["subagents"],
): SafeId<"chatSubagentRun">[] =>
  subagents.flatMap((entry) =>
    entry.action === SUBAGENT_ACTION.continue
      ? [brandRequestedChatSubagentRunId(entry.runId)]
      : [],
  );

/** What the first step of every metered subtask costs together. */
const firstStepUnits = (subagents: readonly PricedSubagent[]): number => {
  let units = 0;
  for (const { price } of subagents) {
    units += price.type === "priced" ? price.stepUnits : 0;
  }
  return units;
};

/**
 * Each subtask's step price, and the balance the batch is admitted from,
 * before the batch holds anything: a new run is priced at the effort and
 * model it starts with, a continuation at those its run keeps. A
 * continuation of a run this member cannot see is refused here. A read that
 * fails fails the batch closed, as an insufficient balance does.
 */
const priceSubagentBatch = async (
  context: SubagentBatchContext,
  subagents: SpawnSubagentsInput["subagents"],
): Promise<Result<PricedSubagentBatch, string>> => {
  if (!env.USAGE_ENFORCEMENT_ENABLED) {
    return Result.ok({
      subagents: subagents.map((entry) => ({
        entry,
        price: UNMETERED_SUBAGENT,
      })),
      usage: { type: "unmetered" },
    });
  }
  const { props, dependencies, roleModels } = context;
  const continued = await dependencies.runs.peek({
    safeDb: props.safeDb,
    owner: ownerOf(props),
    runIds: continuedRunIds(subagents),
  });
  if (Result.isError(continued)) {
    return Result.err(USAGE_UNVERIFIED_MESSAGE);
  }
  const priced = subagents.map((entry): PricedSubagent => {
    if (entry.action !== SUBAGENT_ACTION.continue) {
      return {
        entry,
        price: subagentStepPrice({
          context,
          run: startRunModel(entry, roleModels),
        }),
      };
    }
    const run = continued.value.get(
      brandRequestedChatSubagentRunId(entry.runId),
    );
    return {
      entry,
      price:
        run === undefined
          ? { type: "refused", message: notFoundMessage(entry.runId) }
          : subagentStepPrice({ context, run }),
    };
  });
  const required = firstStepUnits(priced);
  if (required === 0) {
    return Result.ok({ subagents: priced, usage: { type: "unmetered" } });
  }
  const checked = await props.safeDb(
    async (tx) =>
      await dependencies.assertUsageAvailable({
        tx,
        organizationId: props.organizationId,
        required,
      }),
  );
  if (Result.isError(checked)) {
    return Result.err(USAGE_UNVERIFIED_MESSAGE);
  }
  return checked.value.ok
    ? Result.ok({
        subagents: priced,
        usage: { type: "metered", balanceAtStart: checked.value.available },
      })
    : Result.err(checked.value.error.message);
};

/**
 * Batch-level usage pre-flight for the whole `spawn_subagents` call.
 *
 * `recordUsageEvent({ actionType: "subagent" })` (see `runSubagent` /
 * `createTanStackAIAnalyticsCallbacks`) deliberately never checks balance:
 * that is the pre-flight's job, the same split as everywhere else in the
 * usage ledger, and the metering still charges each step by its tokens. The
 * route-level `requiresUsage` pre-flight only covers the parent `chat` unit;
 * without this, one tool call could dispatch up to `MAX_SUBAGENTS_PER_CALL`
 * metered runs against an organization at its cap. Like a chat turn, the
 * balance read at the start must cover each subtask's first step; every
 * later step is admitted from what is left of it (`createSubagentStepLedger`).
 */
const preflightSubagentBatchUsage = ({
  subagents,
  usage,
}: SubagentExecutionInput): Result<void, string> => {
  const required = firstStepUnits(subagents);
  switch (usage.type) {
    case "unmetered":
      return required === 0
        ? Result.ok(undefined)
        : Result.err(USAGE_UNVERIFIED_MESSAGE);
    case "metered":
      return required <= usage.balanceAtStart
        ? Result.ok(undefined)
        : Result.err(
            `Usage limit exceeded: need ${String(required)}, have ${String(usage.balanceAtStart)}`,
          );
    default:
      usage satisfies never;
      return panic(`Unhandled batch usage: ${String(usage)}`);
  }
};

type SubagentStepLedger = {
  admit: (price: SubagentStepPrice) => SubagentStepAllowance;
  /** Hands back a step admitted for a subtask refused before it ran. */
  release: (price: SubagentStepPrice) => void;
};

/**
 * Admits the batch's model steps from the balance it read at the start.
 * Metering debits a step only after it has ended, so reading the balance
 * again cannot bound a run, nor parallel runs reading it at once. This
 * counter can: a step is admitted only while everything the batch admitted,
 * this step included, fits the starting balance, and it is counted as it is
 * admitted, synchronously, so parallel runs never both take the last units.
 * A subtask on the organization's own key costs nothing and is not counted.
 */
const createSubagentStepLedger = (
  usage: SubagentBatchUsage,
): SubagentStepLedger => {
  let admittedUnits = 0;
  return {
    admit: (price) => {
      if (
        usage.type === "unmetered" ||
        price.type !== "priced" ||
        price.stepUnits === 0
      ) {
        return SUBAGENT_STEP_ALLOWANCE.allowed;
      }
      if (usage.balanceAtStart - admittedUnits < price.stepUnits) {
        return SUBAGENT_STEP_ALLOWANCE.usageExhausted;
      }
      admittedUnits += price.stepUnits;
      return SUBAGENT_STEP_ALLOWANCE.allowed;
    },
    release: (price) => {
      if (usage.type === "metered" && price.type === "priced") {
        admittedUnits -= price.stepUnits;
      }
    },
  };
};

const prepareStart = async ({
  props,
  runs,
  entry,
  runModel,
}: {
  props: CreateSpawnSubagentsToolProps;
  runs: SubagentRunStore;
  entry: StartSubagentEntry;
  runModel: SubagentRunModel;
}): Promise<PreparedSubagent> => {
  const listed = await (async (): Promise<
    Result<CurrentDocumentScope, string>
  > => {
    if (entry.documentRefs === undefined) {
      return Result.ok({ scope: SUBAGENT_ALL_DOCUMENTS, dropped: 0 });
    }
    const targets = props.refRegistry.resolveEntityRefTargets(
      entry.documentRefs,
    );
    if (Result.isError(targets)) {
      return Result.err(targets.error.message);
    }
    return (
      await currentDocumentScope({
        props,
        runs,
        stored: {
          type: "listed",
          documentIds: targets.value.map(({ entityId }) => entityId),
        },
      })
    ).mapError(() => "The documents could not be checked; try again.");
  })();
  if (Result.isError(listed)) {
    return { type: "refused", message: listed.error };
  }
  const { scope, dropped } = listed.value;
  if (scope.type === "listed" && scope.documents.length === 0) {
    return {
      type: "refused",
      message:
        "None of the listed documents can be opened in this chat; pass refs from read tools.",
    };
  }
  const started = await runs.start({
    safeDb: props.safeDb,
    owner: ownerOf(props),
    workspaceId: props.workspaceId,
    ...runModel,
    documentScope: scope,
  });
  if (Result.isError(started)) {
    return {
      type: "refused",
      message: "The subagent run could not be recorded; try again.",
    };
  }
  return {
    type: "ready",
    prepared: {
      run: started.value,
      documentScope: scope,
      droppedDocuments: dropped,
      messages: [
        buildSubagentUserMessage({
          sections: [
            entry.task,
            entry.context === undefined
              ? undefined
              : `Context:\n${entry.context}`,
            documentScopeNote(scope, props.refRegistry),
          ],
        }),
      ],
    },
  };
};

/** Whether a run's member may still read everything the run read. */
type SubagentReadsCheck = { type: "readable" } | { type: "unreadable" };

/**
 * A continuation replays what the run's tools showed its model, so it runs
 * only while the acting member can still read every matter the run read in
 * this chat and every document it read, in one of those matters: one
 * deleted, moved elsewhere, or behind access since lost refuses the run.
 */
const checkSubagentReads = async ({
  props,
  runs,
  reads,
}: {
  props: CreateSpawnSubagentsToolProps;
  runs: SubagentRunStore;
  reads: SubagentRunReads;
}): Promise<Result<SubagentReadsCheck, SafeDbError>> => {
  if (reads.type === "unattributable") {
    return Result.ok({ type: "unreadable" });
  }
  const authorized = new Set(props.toolWorkspaceIds);
  if (!reads.workspaceIds.every((matter) => authorized.has(matter))) {
    return Result.ok({ type: "unreadable" });
  }
  const documentIds = [...new Set(reads.documentIds)];
  if (documentIds.length === 0) {
    return Result.ok({ type: "readable" });
  }
  return (
    await runs.readableDocuments({
      safeDb: props.safeDb,
      documentIds,
      workspaceIds: reads.workspaceIds,
    })
  ).map((readable) =>
    readable.length === documentIds.length
      ? { type: "readable" }
      : { type: "unreadable" },
  );
};

/**
 * The parent's answer to a continuation whose reads its member lost, or
 * whose reads no ref names.
 */
export const SUBAGENT_READS_UNREADABLE_MESSAGE =
  "This subagent run read documents or matters that can no longer be opened in this chat, so it cannot be continued. Start a new subagent with the task instead.";

const prepareContinuation = async ({
  props,
  runs,
  entry,
}: {
  props: CreateSpawnSubagentsToolProps;
  runs: SubagentRunStore;
  entry: ContinueSubagentEntry;
}): Promise<PreparedSubagent> => {
  const claimed = await runs.claim({
    safeDb: props.safeDb,
    owner: ownerOf(props),
    runId: brandRequestedChatSubagentRunId(entry.runId),
  });
  if (Result.isError(claimed)) {
    return {
      type: "refused",
      message: "The subagent run could not be loaded; try again.",
    };
  }
  const claim = claimed.value;
  switch (claim.type) {
    case "not_found":
      return { type: "refused", message: notFoundMessage(entry.runId) };
    case "busy":
      return {
        type: "refused",
        message: `Subagent run ${entry.runId} is still running; continue it after its result arrives.`,
      };
    case "expired":
      return {
        type: "refused",
        message: `Subagent run ${entry.runId} is past its retention and can no longer be continued; start a new subagent instead.`,
      };
    case "claimed":
      break;
    default:
      claim satisfies never;
      return panic(`Unhandled claim: ${String(claim)}`);
  }
  const { run } = claim;
  const reads = await checkSubagentReads({ props, runs, reads: run.reads });
  if (Result.isError(reads) || reads.value.type === "unreadable") {
    await releaseUnran({
      props,
      runs,
      run,
      status: CHAT_SUBAGENT_RUN_STATUS.failed,
    });
    return {
      type: "refused",
      message: Result.isError(reads)
        ? "The subagent's documents could not be checked; try again."
        : SUBAGENT_READS_UNREADABLE_MESSAGE,
    };
  }
  // Access is decided now, for this turn: a listed document revoked since
  // the run started, and never read, leaves its scope.
  const current = await currentDocumentScope({
    props,
    runs,
    stored: run.documentScope,
  });
  if (Result.isError(current)) {
    await releaseUnran({
      props,
      runs,
      run,
      status: CHAT_SUBAGENT_RUN_STATUS.failed,
    });
    return {
      type: "refused",
      message: "The subagent's documents could not be checked; try again.",
    };
  }
  const { scope, dropped } = current.value;
  return {
    type: "ready",
    prepared: {
      run,
      documentScope: scope,
      droppedDocuments: dropped,
      messages: [
        ...rebindSubagentTranscript({
          transcript: run.transcript,
          refBindings: run.refBindings,
          refRegistry: props.refRegistry,
        }),
        buildSubagentUserMessage({
          sections: [
            entry.instruction,
            dropped === 0 ? null : documentScopeNote(scope, props.refRegistry),
          ],
        }),
      ],
    },
  };
};

const SUBAGENT_RUN_SETTLE_FAILURE = failureSink({
  event: "chat.subagent_run_settle_failed",
  expected: [],
});

/**
 * Release a held run without a new step: its scope, reads and transcript
 * stay as stored, and nothing of it reaches this turn's refs, so a refused
 * run binds no ref the member may no longer open.
 */
const releaseUnran = async ({
  props,
  runs,
  run,
  status,
}: {
  props: CreateSpawnSubagentsToolProps;
  runs: SubagentRunStore;
  run: ClaimedSubagentRun;
  status: SettledSubagentRunStatus;
}) => {
  const released = await runs.release({
    safeDb: props.turnSafeDb,
    owner: ownerOf(props),
    run,
    status,
  });
  // Left `running`, the run is claimable again once its lease lapses.
  if (Result.isError(released)) {
    observeFailure(released.error, {
      sink: SUBAGENT_RUN_SETTLE_FAILURE,
      ctx: { runId: run.id },
    });
  }
};

/** The parent's answer when a run's step could not be stored. */
export const SUBAGENT_STEP_NOT_SAVED_MESSAGE =
  "The subagent's latest step could not be saved, so its result is withheld; continue the run once its lease lapses, or start a new subagent.";

/** The parent's answer when another turn took the run over meanwhile. */
export const SUBAGENT_RUN_TAKEN_OVER_MESSAGE =
  "Another turn took this subagent run over before its latest step was saved, so its result is withheld; continue the run after that turn's result arrives.";

/** Whether a step's settlement stored it, and else what the parent reads. */
type SubagentSettlement =
  { type: "saved" } | { type: "unsaved"; message: string };

const settleAndReport = async ({
  props,
  runs,
  run,
  status,
  documentScope,
  reads,
  transcript,
}: {
  props: CreateSpawnSubagentsToolProps;
  runs: SubagentRunStore;
  run: ClaimedSubagentRun;
  status: SettledSubagentRunStatus;
  documentScope: StoredSubagentDocumentScope;
  reads: SubagentRunReads;
  transcript: readonly ChatMessage[];
}): Promise<SubagentSettlement> => {
  const settled = await runs.settle({
    safeDb: props.turnSafeDb,
    owner: ownerOf(props),
    run,
    status,
    documentScope,
    reads,
    transcript,
    refRegistry: props.refRegistry,
  });
  // A run left `running` is claimable again once its lease lapses, so
  // nothing is stuck for good; the lease fence keeps this write off a run
  // another turn holds.
  if (Result.isError(settled)) {
    observeFailure(settled.error, {
      sink: SUBAGENT_RUN_SETTLE_FAILURE,
      ctx: { runId: run.id },
    });
    return { type: "unsaved", message: SUBAGENT_STEP_NOT_SAVED_MESSAGE };
  }
  return settled.value
    ? { type: "saved" }
    : { type: "unsaved", message: SUBAGENT_RUN_TAKEN_OVER_MESSAGE };
};

type SubagentResultOfArgs = {
  index: number;
  runId: string;
  run: RunSubagentResult;
  /** The question the run asked its parent, if it asked one. */
  question: string | null;
  proposals: readonly SubagentWriteProposal[];
  droppedDocuments: number;
};

const SUBAGENT_BUDGET_EXHAUSTED_MESSAGE =
  "The subagent used its whole step budget without answering; continue it to give it another budget, or start it with a higher effort.";

const SUBAGENT_USAGE_EXHAUSTED_MESSAGE =
  "The organization's usage balance cannot cover the subagent's next step; continue it once usage is available.";

/**
 * How a finished run reads to its parent. A question wins over how the last
 * step ended: asking ends the run after a tool step, which otherwise reads
 * as a spent budget. A provider failure still reads as a failure.
 */
export const subagentResultOf = ({
  index,
  runId,
  run,
  question,
  proposals,
  droppedDocuments,
}: SubagentResultOfArgs): SpawnSubagentsResult => {
  const withNotes = (text: string) =>
    appendDroppedDocuments(
      appendProposedWrites(text, proposals),
      droppedDocuments,
    );
  const asked = (text: string) => ({
    index,
    status: SUBAGENT_RESULT_STATUS.needsInput,
    runId,
    question: withNotes(frameSubagentQuestion(text)),
  });
  const failed = (message: string) => ({
    index,
    status: SUBAGENT_RESULT_STATUS.failed,
    runId,
    error: withNotes(message),
  });
  switch (run.outcome) {
    case "completed":
      return question === null
        ? {
            index,
            status: SUBAGENT_RESULT_STATUS.completed,
            runId,
            result: withNotes(run.text),
          }
        : asked(question);
    case "failed":
      switch (run.reason) {
        case "run-error":
          return failed(run.message);
        case "tool_calls":
          return question === null
            ? {
                index,
                status: SUBAGENT_RESULT_STATUS.budgetExhausted,
                runId,
                error: withNotes(SUBAGENT_BUDGET_EXHAUSTED_MESSAGE),
              }
            : asked(question);
        case "usage_exhausted":
          return question === null
            ? {
                index,
                status: SUBAGENT_RESULT_STATUS.budgetExhausted,
                runId,
                error: withNotes(SUBAGENT_USAGE_EXHAUSTED_MESSAGE),
              }
            : asked(question);
        case "content_filter":
        case "empty":
        case "length":
          return question === null ? failed(run.message) : asked(question);
        default:
          run.reason satisfies never;
          return panic(`Unhandled subagent failure: ${String(run.reason)}`);
      }
    default:
      run satisfies never;
      return panic(`Unhandled subagent outcome: ${String(run)}`);
  }
};

/** The status a run is stored as for the result its parent read. */
const STORED_STATUS_BY_RESULT = {
  [SUBAGENT_RESULT_STATUS.completed]: CHAT_SUBAGENT_RUN_STATUS.completed,
  [SUBAGENT_RESULT_STATUS.needsInput]: CHAT_SUBAGENT_RUN_STATUS.needsInput,
  [SUBAGENT_RESULT_STATUS.budgetExhausted]:
    CHAT_SUBAGENT_RUN_STATUS.budgetExhausted,
  [SUBAGENT_RESULT_STATUS.failed]: CHAT_SUBAGENT_RUN_STATUS.failed,
} as const satisfies Record<
  SpawnSubagentsResult["status"],
  SettledSubagentRunStatus
>;

export const runCheckedSubagentBatch = async <N>({
  proof,
}: CheckedOperationContext<
  typeof SUBAGENT_BATCH_ALLOWED,
  SubagentExecutionInput,
  N
>) => {
  const { props, dependencies, subagents, roleModels, usage, abortSignal } =
    proof.input.value;
  const ledger = createSubagentStepLedger(usage);
  // Every subtask's first step is admitted before any runs, so a sibling's
  // later steps never take it; the pre-flight checked they all fit.
  for (const { price } of subagents) {
    if (ledger.admit(price) !== SUBAGENT_STEP_ALLOWANCE.allowed) {
      panic("The checked batch admits every subtask's first step");
    }
  }
  const runOneSubagent = async (
    { entry, price }: PricedSubagent,
    index: number,
  ): Promise<SpawnSubagentsResult> => {
    if (price.type === "refused") {
      return {
        index,
        status: SUBAGENT_RESULT_STATUS.failed,
        error: price.message,
      };
    }
    const prepared = await (async (): Promise<PreparedSubagent> => {
      switch (entry.action) {
        case undefined:
        case SUBAGENT_ACTION.start:
          return await prepareStart({
            props,
            runs: dependencies.runs,
            entry,
            runModel: startRunModel(entry, roleModels),
          });
        case SUBAGENT_ACTION.continue:
          return await prepareContinuation({
            props,
            runs: dependencies.runs,
            entry,
          });
        default:
          entry satisfies never;
          return panic(`Unhandled subagent action: ${String(entry)}`);
      }
    })();
    if (prepared.type === "refused") {
      // Its first step never runs: the batch's other subtasks may take it.
      ledger.release(price);
      return {
        index,
        status: SUBAGENT_RESULT_STATUS.failed,
        error: prepared.message,
      };
    }
    const { run, documentScope, droppedDocuments, messages } =
      prepared.prepared;
    const profile = SUBAGENT_EFFORT_PROFILES[run.effort];
    const turnModel =
      profile.model === SUBAGENT_MODEL_SOURCE.turn
        ? props.turnModel
        : undefined;
    // What this turn's tool calls show the run's model joins what it read
    // before; the toolset is this run's own, so parallel runs keep apart.
    const readLedger = createSubagentReadLedger(run.reads);
    // Fresh per-run buffer: the toolset's proposal wrappers record into it,
    // so this subagent's result carries only its own proposed writes.
    const proposalBuffer = createSubagentProposalBuffer();
    const parentQuestion = createSubagentParentQuestion();
    const tools = {
      ...props.buildSubagentToolset({
        proposalSink: proposalBuffer.sink,
        documentScope,
        reads: readLedger,
      }),
      ...parentQuestion.tools,
    };
    try {
      const outcome = await dependencies.runSubagent({
        admission: requireChatToolModelAdmission(props.modelAdmission),
        organizationId: props.organizationId,
        orgAIConfig: props.orgAIConfig,
        managedAIResidency: props.managedAIResidency,
        task: SUBAGENT_MODEL_TASK[profile.model],
        modelId: dispatchModelIdOf(run, props.turnModel),
        reasoningEffort:
          run.modelId === null ? turnModel?.reasoningEffort : undefined,
        ...buildSubagentSystemPrompt({
          organizationAIInstructions: props.organizationAIInstructions ?? "",
          expectedOutput:
            entry.action === SUBAGENT_ACTION.continue
              ? undefined
              : entry.expectedOutput,
          tools,
        }),
        tenantWorkspaceIds: props.workspaceId ? [props.workspaceId] : [],
        messages,
        tools,
        abortSignal:
          abortSignal ?? AbortSignal.timeout(SUBAGENT_FALLBACK_TIMEOUT_MS),
        maxSteps: profile.maxSteps,
        stopRequested: () => parentQuestion.question() !== null,
        nextStepAllowance:
          usage.type === "metered" &&
          price.type === "priced" &&
          price.stepUnits > 0
            ? () => ledger.admit(price)
            : undefined,
        delegationDepth: props.delegationDepth + 1,
        metering: {
          safeDb: props.safeDb,
          userId: props.userId,
          workspaceId: props.workspaceId,
          serviceTier: "standard",
          feature: "subagent",
          sessionId: props.threadId,
          traceId: Bun.randomUUIDv7(),
        },
        thirdPartyBoundary: props.thirdPartyBoundary,
      });
      const result = subagentResultOf({
        index,
        runId: run.id,
        run: outcome,
        question: parentQuestion.question(),
        proposals: proposalBuffer.list(),
        droppedDocuments,
      });
      const settlement = await settleAndReport({
        props,
        runs: dependencies.runs,
        run,
        status: STORED_STATUS_BY_RESULT[result.status],
        documentScope: storedDocumentScopeOf(documentScope),
        reads: readLedger.reads(),
        transcript: outcome.transcript,
      });
      // A result is published only with the transcript a continuation of it
      // resumes from.
      switch (settlement.type) {
        case "saved":
          return result;
        case "unsaved":
          return {
            index,
            status: SUBAGENT_RESULT_STATUS.failed,
            runId: run.id,
            error: settlement.message,
          };
        default:
          settlement satisfies never;
          return panic(`Unhandled settlement: ${String(settlement)}`);
      }
    } catch (error) {
      // A run that threw (or was stopped) keeps the transcript it started
      // from, so it can still be continued.
      await settleAndReport({
        props,
        runs: dependencies.runs,
        run,
        status: CHAT_SUBAGENT_RUN_STATUS.failed,
        documentScope: storedDocumentScopeOf(documentScope),
        reads: readLedger.reads(),
        transcript: messages.slice(0, -1),
      });
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      return {
        index,
        status: SUBAGENT_RESULT_STATUS.failed,
        runId: run.id,
        error: subagentThrownErrorMessage(error),
      };
    }
  };

  // The boundary holds cumulative mutable anonymization state
  // (`redactionMap`, `placeholderOffsets`), so concurrent subagents
  // sharing it would race on those maps. Run sequentially in
  // anonymized mode; parallelism is safe (and preserved) otherwise.
  if (props.thirdPartyBoundary.type === "anonymized") {
    const results: SpawnSubagentsResult[] = [];
    for (const [index, sub] of subagents.entries()) {
      // db-await-in-loop: anonymized subagents share the boundary's mutable redaction state, so they run one at a time; MAX_SUBAGENTS_PER_CALL bounds them
      results.push(await runOneSubagent(sub, index));
    }
    return { results };
  }

  // db-await-in-loop: bounded fan-out: MAX_SUBAGENTS_PER_CALL independent model runs per call
  const results = await Promise.all(subagents.map(runOneSubagent));

  return { results };
};

export const createSpawnSubagentsTool = (
  props: CreateSpawnSubagentsToolProps,
) => {
  const dependencies = props.dependencies ?? defaultSpawnSubagentsDependencies;
  return {
    [SPAWN_SUBAGENTS_TOOL_NAME]: SPAWN_SUBAGENTS_TOOL_DEFINITION.server(
      async ({ subagents: requested }, ctx) => {
        // Stored run ids are lowercase; a continuation is priced, looked up
        // and claimed by this one spelling of its id.
        const subagents = requested.map((entry) =>
          entry.action === SUBAGENT_ACTION.continue
            ? { ...entry, runId: entry.runId.toLowerCase() }
            : entry,
        );
        const modelTier = requireChatToolModelAdmission(
          props.modelAdmission,
        ).modelTier;
        const roleModelInfo = (task: ModelTask) =>
          getTanStackTextModelInfoForTask(task, props.orgAIConfig, {
            organizationId: props.organizationId,
            dataClass: "customer",
            modelTier,
          });
        // Resolved once for the whole batch; each subagent's `model`
        // override is validated against its effort's role.
        const roleModels: SubagentRoleModels = {
          [SUBAGENT_MODEL_SOURCE.fast]: roleModelInfo(
            SUBAGENT_MODEL_TASK[SUBAGENT_MODEL_SOURCE.fast],
          ),
          [SUBAGENT_MODEL_SOURCE.turn]: roleModelInfo(
            SUBAGENT_MODEL_TASK[SUBAGENT_MODEL_SOURCE.turn],
          ),
        };

        const context = { props, dependencies, roleModels, modelTier };
        const failAll = (error: string) => ({
          results: subagents.map((_sub, index) => ({
            index,
            status: SUBAGENT_RESULT_STATUS.failed,
            error,
          })),
        });
        const priced = await priceSubagentBatch(context, subagents);
        if (Result.isError(priced)) {
          return failAll(priced.error);
        }
        // Whole-batch pre-flight: dispatches nothing (no provider calls, no
        // usage events) when the org cannot afford every subtask's first step.
        const authorization = await authorizeOperation({
          kind: SUBAGENT_BATCH_ALLOWED,
          input: {
            ...context,
            subagents: priced.value.subagents,
            usage: priced.value.usage,
            abortSignal: ctx?.abortSignal,
          },
          check: async (input) =>
            await Promise.resolve(preflightSubagentBatchUsage(input)),
        });
        if (Result.isError(authorization)) {
          return failAll(authorization.error);
        }

        return await authorization.value.execute(
          async (operation) => await runCheckedSubagentBatch(operation),
        );
      },
    ),
  };
};
