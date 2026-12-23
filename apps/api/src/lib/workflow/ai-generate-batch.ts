import type { DocumentPart, TextPart } from "@tanstack/ai";
import type {
  AnthropicDocumentMetadata,
  AnthropicTextMetadata,
} from "@tanstack/ai-anthropic";
import { Result } from "better-result";

import { resolveCaching } from "@/api/lib/ai-config";
import type { AIRequestServiceTier, OrgAIConfig } from "@/api/lib/ai-config";
import { captureError } from "@/api/lib/analytics/capture";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { AIUsageMetering } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import type { DocumentTooLargeError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { sanitizeForPrompt, untrustedText } from "@/api/lib/prompt-safety";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { splitPropertiesForBudget } from "@/api/lib/structured-output-budget";
import { markTanStackCacheBreakpoint } from "@/api/lib/tanstack-ai-caching";
import {
  resolveRunModel,
  resolveTanStackTextModel,
  streamTanStackObjectForTask,
  structuredOutputWireJsonSchema,
} from "@/api/lib/tanstack-ai-generate";
import {
  isMockTextAdapter,
  modelRuntimeTarget,
} from "@/api/lib/tanstack-ai-models";
import { answerSchemaForShape } from "@/api/lib/workflow/ai-answer-schema";
import type { Answer } from "@/api/lib/workflow/ai-answer-schema";
import {
  buildBatchSchema,
  buildDocxBlocksMessage,
  buildExtractedFileMessage,
  buildPromptsMessage,
  buildTextInputsMessage,
  WORKFLOW_SYSTEM_PROMPT,
} from "@/api/lib/workflow/ai-prompts";
import {
  decodeSystemOneAnswers,
  planSystemOneAnswers,
} from "@/api/lib/workflow/decisions/answer-questions";
import { decideMany } from "@/api/lib/workflow/decisions/decide";
import type { DecisionGenerationOptions } from "@/api/lib/workflow/decisions/decide";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import type { PreparedInputFile } from "@/api/lib/workflow/generate-batch";
import type { TextInput } from "@/api/lib/workflow/generate-batch-shared";
import type { AIBatchProperty } from "@/api/lib/workflow/get-execution-plan";
import type {
  AIJustificationOutput,
  JustificationFilenames,
} from "@/api/lib/workflow/parse-justifications";
import {
  fitFilesToRequestBudget,
  logRequestFit,
  requestBudgetBytesForTask,
  textBytes,
} from "@/api/lib/workflow/request-budget";
import type { RequestFit } from "@/api/lib/workflow/request-budget";
import { getWorkflowBatchAITimeoutMs } from "@/api/lib/workflow/run-logic";
import {
  consumePartialAnswers,
  consumeTanStackPartialAnswer,
  formatPartialAnswer,
} from "@/api/lib/workflow/streaming-answer";
import type { PartialAnswerUpdate } from "@/api/lib/workflow/streaming-answer";
import {
  outputFromSystemOneOutcomes,
  questionsFromProperties,
  sourcesFromPreparedFiles,
  splitPropertiesForSystemOne,
  SYSTEM_ONE_BATCH_LANGUAGE,
  systemOneDocumentHeader,
} from "@/api/lib/workflow/system-one-batch";

type GenerateWorkflowDataProps = {
  files: PreparedInputFile[];
  properties: AIBatchProperty[];
  filenames: JustificationFilenames;
  textInputs: TextInput[];
  /** Instructions of the skills the property prompts link, or null for none. */
  linkedSkillsMessage: string | null;
  abortSignal: AbortSignal;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  workspaceId: SafeId<"workspace">;
  entityVersionId: string;
  orgAIConfig?: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
  serviceTier: AIRequestServiceTier;
  usageMetering?: AIUsageMetering | undefined;
  onPartialAnswer?:
    ((update: PartialAnswerUpdate) => Promise<void> | void) | undefined;
  /** Injected by tests; the org's resolved decision model otherwise, null for none. */
  decisionModel?: DecisionModel | null | undefined;
  /** External model-resolution boundary, injected by focused integration tests. */
  resolveTextModel?: typeof resolveTanStackTextModel | undefined;
};

export type WorkflowDataOutput = Record<
  string,
  { answer: Answer; justification: AIJustificationOutput }
>;

export type WorkflowDataGeneration = {
  output: WorkflowDataOutput;
  refusedPropertyIds: ReadonlySet<SafeId<"property">>;
  /** The batch as it was asked, each property in its resolved answer shape. */
  properties: AIBatchProperty[];
  fit: RequestFit<PreparedInputFile>;
};

/**
 * What a finished batch holds for one property it was asked. A property the
 * request owed an answer for but whose entry is absent is `omitted`: the
 * request failed for it, which says nothing about the document, so a caller
 * must fail rather than read it as "not stated".
 */
export type PropertyOutput =
  | { type: "returned"; result: WorkflowDataOutput[string] }
  | { type: "refused" }
  /** A select with no options is left out of the request: nothing could be
   *  chosen, so there is no answer to owe. */
  | { type: "not-asked" }
  | { type: "omitted" };

export const propertyOutput = (
  generation: Pick<WorkflowDataGeneration, "output" | "refusedPropertyIds">,
  property: AIBatchProperty,
): PropertyOutput => {
  if (generation.refusedPropertyIds.has(property.id)) {
    return { type: "refused" };
  }
  const result = generation.output[property.id];
  if (result !== undefined) {
    return { type: "returned", result };
  }
  return answerSchemaForShape(property.content, property.answerShape) === null
    ? { type: "not-asked" }
    : { type: "omitted" };
};

/** Everything but the tier, which only the chunk's admission can state. */
type WorkflowAIAnalyticsProps = Omit<
  Parameters<typeof createTanStackAIAnalyticsCallbacks>[0],
  "modelTier"
>;

type BuildWorkflowAIAnalyticsPropsInput = {
  entityVersionId: string;
  organizationId: SafeId<"organization">;
  orgAIConfig: OrgAIConfig | null;
  propertyCount: number;
  usageMetering?: AIUsageMetering | undefined;
  workspaceId: SafeId<"workspace">;
};

export const buildWorkflowAIAnalyticsProps = ({
  entityVersionId,
  organizationId,
  orgAIConfig,
  propertyCount,
  usageMetering,
  workspaceId,
}: BuildWorkflowAIAnalyticsPropsInput): WorkflowAIAnalyticsProps => ({
  dataClass: "customer" as const,
  feature: "workflow.generate-batch",
  modelTask: "pdf",
  orgAIConfig,
  properties: {
    entity_version_id: entityVersionId,
    organization_id: organizationId,
    property_count: propertyCount,
    workspace_id: workspaceId,
  },
  sessionId: entityVersionId,
  traceId: Bun.randomUUIDv7(),
  ...(usageMetering ? { usageMetering } : {}),
});

const SYSTEM_ONE_ERROR_SOURCE = "workflow.generate-batch.system-one";

type SystemOnePhaseOptions = {
  generation: (
    properties: AIBatchProperty[],
  ) => Extract<DecisionGenerationOptions, { dataClass: "customer" }>;
  decisionModel: DecisionModel | null | undefined;
  usageMetering: AIUsageMetering | undefined;
  orgAIConfig: OrgAIConfig | null | undefined;
  properties: AIBatchProperty[];
  files: readonly PreparedInputFile[];
  textInputs: TextInput[];
  abortSignal: AbortSignal;
  onPartialAnswer:
    ((update: PartialAnswerUpdate) => Promise<void> | void) | undefined;
};

type SystemOnePhaseResult = {
  output: WorkflowDataOutput;
  refusedPropertyIds: SafeId<"property">[];
  /** What the generative model still owes, in batch order. */
  generative: AIBatchProperty[];
};

/**
 * The decision model answers the closed-answer properties of one batch.
 * The shared decision runtime owns fallback for planned questions. Text and
 * unplanned properties continue through normal batch generation.
 */
const askSystemOne = async ({
  generation,
  decisionModel,
  usageMetering,
  orgAIConfig,
  properties,
  files,
  textInputs,
  abortSignal,
  onPartialAnswer,
}: SystemOnePhaseOptions): Promise<
  Result<SystemOnePhaseResult, WorkflowIntegrationError>
> => {
  const fallbackAll: SystemOnePhaseResult = {
    output: {},
    refusedPropertyIds: [],
    generative: properties,
  };
  const { systemOne, generative } = splitPropertiesForSystemOne(properties);
  if (systemOne.length === 0) {
    return Result.ok(fallbackAll);
  }

  const preparation = await Result.tryPromise({
    try: async () => await sourcesFromPreparedFiles(files, textInputs),
    catch: (cause) =>
      new WorkflowIntegrationError({
        message: "Workflow System One source preparation failed",
        cause,
      }),
  });
  const prepared = preparation.isErr()
    ? Result.err(preparation.error)
    : preparation.value;
  if (Result.isError(prepared)) {
    captureError(
      prepared.error,
      handlerErrorContext("workflow.askSystemOne.prepared_error", {
        source: SYSTEM_ONE_ERROR_SOURCE,
      }),
    );
    return Result.ok(fallbackAll);
  }
  const { sources, locators } = prepared.value;
  if (sources.length === 0) {
    return Result.ok(fallbackAll);
  }

  const questions = questionsFromProperties(systemOne);
  const plan = planSystemOneAnswers({
    document: systemOneDocumentHeader(files),
    sources,
    language: SYSTEM_ONE_BATCH_LANGUAGE,
    questions,
  });
  if (Object.keys(plan.questions).length === 0) {
    return Result.ok(fallbackAll);
  }

  const { decisions } = await decideMany({
    generation: generation(
      systemOne.filter((property) => plan.plans.has(property.id)),
    ),
    dataClass: "customer",
    id: "workflow.table-batch",
    orgAIConfig,
    state: plan.state,
    questions: plan.questions,
    abortSignal,
    // One call reads the whole batch; the caller's signal still bounds it.
    timeoutMs: 60_000,
    client: decisionModel,
    usageMetering: usageMetering
      ? { ...usageMetering, callId: Bun.randomUUIDv7() }
      : undefined,
  });
  const outcomes = decodeSystemOneAnswers({ plan, questions, decisions });
  const resolved = outputFromSystemOneOutcomes({
    properties: systemOne,
    outcomes,
    locators,
  });
  if (Result.isError(resolved)) {
    return Result.err(resolved.error);
  }
  const { output, refusedPropertyIds } = resolved.value;

  if (onPartialAnswer) {
    for (const property of systemOne) {
      const entry = output[property.id];
      const answer =
        entry === undefined ? null : formatPartialAnswer(entry.answer);
      if (answer === null) {
        continue;
      }
      await onPartialAnswer({ propertyId: property.id, answer });
    }
  }

  return Result.ok({
    output,
    refusedPropertyIds,
    generative: properties.filter(
      (property) =>
        generative.includes(property) || plan.unplanned.includes(property.id),
    ),
  });
};

type ClauseAnswerSources = {
  files: readonly PreparedInputFile[];
  textInputs: readonly TextInput[];
};

/**
 * A clause summary relies on citations that resolve to exact wording, which
 * only a DOCX block offers. One source without blocks makes the whole batch
 * quote: the citation rules and the prompt are shared across its sources. A
 * select label that only gates a column, such as its document type, holds no
 * clause wording, so it is not such a source. Free text can, even as a gate.
 */
export const resolveClauseAnswerShapes = (
  properties: readonly AIBatchProperty[],
  { files, textInputs }: ClauseAnswerSources,
): AIBatchProperty[] => {
  const everyFileHasBlocks = files.every((file) => file.kind === "docx");
  return properties.map((property) => {
    if (property.answerShape !== "clause-summary") {
      return property;
    }
    const gateIds = new Set(
      property.dependencies.flatMap(({ dependsOnPropertyId, condition }) =>
        condition === null ? [] : [dependsOnPropertyId],
      ),
    );
    const everySourceHasBlocks =
      everyFileHasBlocks &&
      textInputs.every(
        ({ propertyId, valueKind }) =>
          valueKind === "label" && gateIds.has(propertyId),
      );
    return everySourceHasBlocks
      ? property
      : { ...property, answerShape: "clause-quote" };
  });
};

export const generateWorkflowData = async ({
  files,
  properties: requestedProperties,
  filenames,
  textInputs,
  linkedSkillsMessage,
  abortSignal,
  entityVersionId,
  organizationId,
  admission,
  workspaceId,
  orgAIConfig,
  managedAIResidency,
  promptCachingEnabled,
  serviceTier,
  usageMetering,
  onPartialAnswer,
  decisionModel,
  resolveTextModel,
}: GenerateWorkflowDataProps): Promise<
  Result<
    WorkflowDataGeneration,
    WorkflowIntegrationError | DocumentTooLargeError
  >
> => {
  const properties = resolveClauseAnswerShapes(requestedProperties, {
    files,
    textInputs,
  });
  const textInputsMessage =
    textInputs.length > 0 ? buildTextInputsMessage(textInputs) : null;
  const fit = fitFilesToRequestBudget({
    files,
    budgetBytes:
      requestBudgetBytesForTask("pdf", orgAIConfig, {
        dataClass: "customer",
        organizationId,
        modelTier: admission.modelTier,
      }) - (textInputsMessage === null ? 0 : textBytes(textInputsMessage)),
  });
  if (Result.isError(fit)) {
    return Result.err(fit.error);
  }
  logRequestFit(fit.value);

  const cachingDecision = resolveCaching({
    promptCachingEnabled,
    task: "pdf",
    scopeKey: entityVersionId,
  });

  type WorkflowMessagePart =
    DocumentPart<AnthropicDocumentMetadata> | TextPart<AnthropicTextMetadata>;

  const messageContent: WorkflowMessagePart[] = [];

  for (const file of fit.value.files) {
    if (file.kind === "pdf") {
      messageContent.push({
        type: "document",
        source: {
          type: "data",
          value: file.content.toBase64(),
          mimeType: file.mimeType,
        },
      });
      continue;
    }
    if (file.kind === "extracted-text") {
      messageContent.push({
        type: "text",
        content: buildExtractedFileMessage({
          content: sanitizeForPrompt(untrustedText(file.content)),
          simplifiedName: file.simplifiedName,
        }),
      });
      continue;
    }
    // DOCX: serialise folio blocks inline. The model cites block ids back in
    // `justification.citations` instead of bates stamps.
    messageContent.push({
      type: "text",
      content: buildDocxBlocksMessage({
        simplifiedName: file.simplifiedName,
        blocks: file.blocks,
      }),
    });
  }

  if (textInputsMessage !== null) {
    messageContent.push({ type: "text", content: textInputsMessage });
  }

  if (linkedSkillsMessage !== null) {
    messageContent.push({ type: "text", content: linkedSkillsMessage });
  }

  const lastStaticIdx = messageContent.length - 1;
  if (lastStaticIdx >= 0) {
    const lastStatic = messageContent[lastStaticIdx];
    if (lastStatic) {
      messageContent[lastStaticIdx] = markTanStackCacheBreakpoint(lastStatic, {
        decision: cachingDecision,
      });
    }
  }

  const typedPhase = await askSystemOne({
    generation: (plannedProperties) => ({
      completion: "workflow.table-batch",
      userId: admission.userId,
      dataClass: "customer",
      task: "pdf",
      resolveTextModel,
      orgAIConfig,
      managedAIResidency,
      organizationId,
      admission,
      tenantWorkspaceIds: [workspaceId],
      analytics: createTanStackAIAnalyticsCallbacks({
        ...buildWorkflowAIAnalyticsProps({
          entityVersionId,
          organizationId,
          orgAIConfig: orgAIConfig ?? null,
          propertyCount: plannedProperties.length,
          usageMetering,
          workspaceId,
        }),
        modelTier: admission.modelTier,
      }),
      caching: cachingDecision,
      serviceTier,
      messages: [
        {
          role: "user",
          content: [
            ...messageContent,
            { type: "text", content: buildPromptsMessage(plannedProperties) },
          ],
        },
      ],
      system: WORKFLOW_SYSTEM_PROMPT,
      abortSignal,
      deadlineMs: getWorkflowBatchAITimeoutMs(serviceTier),
    }),
    decisionModel,
    usageMetering,
    orgAIConfig,
    properties,
    // The fitted files: System One must not answer from text this request
    // reports as withheld.
    files: fit.value.files,
    textInputs,
    abortSignal,
    onPartialAnswer,
  });
  if (Result.isError(typedPhase)) {
    return Result.err(typedPhase.error);
  }
  const {
    output: systemOneOutput,
    refusedPropertyIds,
    generative: generativeProperties,
  } = typedPhase.value;
  // Only a batch System One answered in full ends here; an empty batch takes
  // the generative path it has always taken.
  if (properties.length > 0 && generativeProperties.length === 0) {
    return Result.ok({
      output: systemOneOutput,
      refusedPropertyIds: new Set(refusedPropertyIds),
      properties,
      fit: fit.value,
    });
  }

  // Resolved up front because the schema budget is a property of the provider,
  // not of the batch: the planner groups properties by dependency signature
  // and cannot know how many of them one request may carry. It resolves in a
  // request scope of its own, so a model that fails to resolve ends the
  // batch's request; each chunk then opens its own.
  const model = await Result.tryPromise({
    try: async () =>
      await resolveRunModel({
        abortSignal: undefined,
        analytics: createTanStackAIAnalyticsCallbacks({
          ...buildWorkflowAIAnalyticsProps({
            entityVersionId,
            organizationId,
            orgAIConfig: orgAIConfig ?? null,
            propertyCount: generativeProperties.length,
            usageMetering,
            workspaceId,
          }),
          modelTier: admission.modelTier,
        }),
        generation: undefined,
        resolve: async () =>
          await (resolveTextModel ?? resolveTanStackTextModel)({
            userId: admission.userId,
            dataClass: "customer",
            managedAIResidency,
            task: "pdf",
            orgAIConfig,
            organizationId,
            admission,
          }),
      }),
    catch: (error) =>
      new WorkflowIntegrationError({
        message: "Workflow AI model resolution failed",
        cause: error,
      }),
  });
  if (Result.isError(model)) {
    return Result.err(model.error);
  }
  const { provider } = model.value;
  const mock = isMockTextAdapter(model.value.adapter);

  const chunks = splitPropertiesForBudget({
    ...modelRuntimeTarget(model.value),
    properties: generativeProperties,
    buildSchema: (chunkProperties) =>
      structuredOutputWireJsonSchema({
        mock,
        outputSchema: buildBatchSchema(chunkProperties, filenames),
        provider,
      }),
  });
  if (Result.isError(chunks)) {
    return Result.err(
      new WorkflowIntegrationError({
        message:
          "A single workflow property does not fit the provider's structured-output budget",
        cause: chunks.error,
      }),
    );
  }

  // Every chunk sends the same `messageContent` prefix, so the cache
  // breakpoint above is warmed once and reused; only the prompt list and the
  // output schema narrow to the chunk.
  const runChunk = async (
    chunkProperties: AIBatchProperty[],
  ): Promise<Result<WorkflowDataOutput, WorkflowIntegrationError>> => {
    const aiAnalytics = createTanStackAIAnalyticsCallbacks({
      ...buildWorkflowAIAnalyticsProps({
        entityVersionId,
        organizationId,
        orgAIConfig: orgAIConfig ?? null,
        propertyCount: chunkProperties.length,
        usageMetering,
        workspaceId,
      }),
      modelTier: admission.modelTier,
    });

    const chunkContent: WorkflowMessagePart[] = [
      ...messageContent,
      { type: "text", content: buildPromptsMessage(chunkProperties) },
    ];

    // Each chunk is one model request, so it gets the per-request budget;
    // before the batch was split, the caller applied that same budget once
    // because a batch *was* one request. The caller's signal (the worker's
    // per-job timeout) still bounds the batch as a whole, so a stalled chunk
    // fails on its own instead of consuming what the remaining chunks need.
    const chunkAbortSignal = AbortSignal.any([
      abortSignal,
      AbortSignal.timeout(getWorkflowBatchAITimeoutMs(serviceTier)),
    ]);

    return await Result.tryPromise({
      try: async () => {
        const stream = streamTanStackObjectForTask({
          userId: admission.userId,
          dataClass: "customer",
          task: "pdf",
          resolveTextModel,
          orgAIConfig,
          managedAIResidency,
          organizationId,
          admission,
          tenantWorkspaceIds: [workspaceId],
          analytics: aiAnalytics,
          caching: cachingDecision,
          serviceTier,
          messages: [{ role: "user", content: chunkContent }],
          system: WORKFLOW_SYSTEM_PROMPT,
          abortSignal: chunkAbortSignal,
          outputSchema: buildBatchSchema(chunkProperties, filenames),
        });

        let rawJson = "";
        let output: WorkflowDataOutput | undefined;
        const propertyIds = chunkProperties.map((property) => property.id);

        for await (const event of stream) {
          if (event.type === "complete") {
            output = event.object;
            continue;
          }

          if (!onPartialAnswer) {
            continue;
          }

          if (event.type === "partial") {
            await consumePartialAnswers({
              partialOutputs: [event.partial],
              propertyIds,
              onPartialAnswer,
            });
            continue;
          }

          rawJson += event.delta;
          await consumeTanStackPartialAnswer({
            rawJson,
            propertyIds,
            onPartialAnswer,
          });
        }

        if (output === undefined) {
          throw new WorkflowIntegrationError({
            message: "Workflow AI generation did not return structured output",
          });
        }

        return output;
      },
      catch: (error) => {
        aiAnalytics.captureError(error);

        return new WorkflowIntegrationError({
          message: "Workflow AI generation failed",
          cause: error,
        });
      },
    });
  };

  // Recursion rather than a loop because the chunks must run strictly in
  // order, and only one at a time: the first chunk writes the shared prompt
  // prefix into the provider's cache and the rest read it, so overlapping
  // them would pay for that prefix once per chunk. Answers from earlier
  // chunks accumulate once by key; the first failure ends the batch.
  const chunkBatches = chunks.value;
  const accumulated = new Map(Object.entries(systemOneOutput));
  const runFromChunk = async (
    index: number,
  ): Promise<Result<WorkflowDataOutput, WorkflowIntegrationError>> => {
    const chunkProperties = chunkBatches.at(index);
    if (chunkProperties === undefined) {
      return Result.ok(Object.fromEntries(accumulated));
    }

    const chunkOutput = await runChunk(chunkProperties);
    if (Result.isError(chunkOutput)) {
      return chunkOutput;
    }
    for (const [key, value] of Object.entries(chunkOutput.value)) {
      accumulated.set(key, value);
    }
    return await runFromChunk(index + 1);
  };

  // Chunk answers accumulate onto the System One answers; the two sets of
  // property ids are disjoint, so neither overwrites the other.
  const generated = await runFromChunk(0);
  return generated.map((output) => ({
    output,
    refusedPropertyIds: new Set(refusedPropertyIds),
    properties,
    fit: fit.value,
  }));
};
