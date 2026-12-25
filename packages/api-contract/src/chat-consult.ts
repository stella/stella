import * as v from "valibot";

/**
 * Activity type persisted on assistant messages for a one-shot multi-model
 * consult turn. Emitted live via `ACTIVITY_SNAPSHOT` (`replace: true`) and
 * persisted verbatim in `chat_messages` so live, persisted, and reloaded
 * projections stay identical.
 */
export const CHAT_CONSULT_ACTIVITY_TYPE = "multi_model_consult" as const;

export const CHAT_CONSULT_MIN_WORKERS = 2;
export const CHAT_CONSULT_MAX_WORKERS = 4;
export const CHAT_CONSULT_MAX_ANSWER_CHARS = 32_000;
/** Rolling-tail byte cap for live plain-text worker previews. */
export const CHAT_CONSULT_MAX_PREVIEW_BYTES = 1024;

export const CHAT_CONSULT_CLOUD_PROVIDERS = [
  "google",
  "openrouter",
  "openai",
  "anthropic",
  "bedrock",
  "mistral",
  "azure_foundry",
  "openai_compatible",
] as const;
export type ChatConsultCloudProvider =
  (typeof CHAT_CONSULT_CLOUD_PROVIDERS)[number];

/**
 * Local harnesses that truthfully support tool-free completions
 * (`startCompletion`).
 */
export const CHAT_CONSULT_LOCAL_HARNESSES = [
  "codex",
  "claude-code",
  "antigravity",
] as const;
export type ChatConsultLocalHarness =
  (typeof CHAT_CONSULT_LOCAL_HARNESSES)[number];

export const CHAT_CONSULT_STATUS = {
  running: "running",
  synthesizing: "synthesizing",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
} as const;
export type ChatConsultStatus =
  (typeof CHAT_CONSULT_STATUS)[keyof typeof CHAT_CONSULT_STATUS];

export const CHAT_CONSULT_WORKER_STATUS = {
  working: "working",
  done: "done",
  error: "error",
} as const;

export const CHAT_CONSULT_ERROR_CODE = {
  cancelled: "cancelled",
  timeout: "timeout",
  providerError: "provider_error",
  entitlementDenied: "entitlement_denied",
  unsupportedAttachment: "unsupported_attachment",
  emptyResponse: "empty_response",
  desktopUnavailable: "desktop_unavailable",
  desktopBusy: "desktop_busy",
  harnessLimited: "harness_limited",
} as const;
export type ChatConsultErrorCode =
  (typeof CHAT_CONSULT_ERROR_CODE)[keyof typeof CHAT_CONSULT_ERROR_CODE];

const consultModelIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(160),
);

export const chatConsultCloudTargetSchema = v.strictObject({
  kind: v.literal("cloud"),
  provider: v.picklist(CHAT_CONSULT_CLOUD_PROVIDERS),
  modelId: consultModelIdSchema,
});
export type ChatConsultCloudTarget = v.InferOutput<
  typeof chatConsultCloudTargetSchema
>;

export const chatConsultLocalTargetSchema = v.strictObject({
  kind: v.literal("local"),
  harness: v.picklist(CHAT_CONSULT_LOCAL_HARNESSES),
  modelId: consultModelIdSchema,
  desktopId: v.optional(v.pipe(v.string(), v.uuid())),
});
export type ChatConsultLocalTarget = v.InferOutput<
  typeof chatConsultLocalTargetSchema
>;

export const chatConsultWorkerTargetSchema = v.variant("kind", [
  chatConsultCloudTargetSchema,
  chatConsultLocalTargetSchema,
]);
export type ChatConsultWorkerTarget = v.InferOutput<
  typeof chatConsultWorkerTargetSchema
>;

export const CHAT_CONSULT_LOCAL_MODE = {
  completion: "completion",
  tools: "tools",
} as const;
export type ChatConsultLocalMode =
  (typeof CHAT_CONSULT_LOCAL_MODE)[keyof typeof CHAT_CONSULT_LOCAL_MODE];

export const chatConsultRequestSchema = v.strictObject({
  workers: v.pipe(
    v.array(chatConsultWorkerTargetSchema),
    v.minLength(CHAT_CONSULT_MIN_WORKERS),
    v.maxLength(CHAT_CONSULT_MAX_WORKERS),
  ),
  synthesizer: v.optional(chatConsultWorkerTargetSchema),
  /**
   * Execution mode for local harness workers:
   * - `"completion"` (default): fast, tool-free completion.
   * - `"tools"`: detached read-only (`plan`) local subagent run with access to
   *   attached files, an optional linked folder, and Stella workspace MCP tools.
   */
  localMode: v.optional(
    v.picklist([
      CHAT_CONSULT_LOCAL_MODE.completion,
      CHAT_CONSULT_LOCAL_MODE.tools,
    ]),
  ),
  /** Optional linked folder on the member's computer for `localMode: "tools"`. */
  linkedFolderId: v.optional(v.pipe(v.string(), v.uuid())),
});
export type ChatConsultRequest = v.InferOutput<typeof chatConsultRequestSchema>;

const chatConsultWorkerUsageSchema = v.strictObject({
  inputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  outputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const consultAttemptSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(10),
);
const consultTimestampMsSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

const chatConsultWorkingWorkerSchema = v.strictObject({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  target: chatConsultWorkerTargetSchema,
  status: v.literal(CHAT_CONSULT_WORKER_STATUS.working),
  startedAt: v.optional(consultTimestampMsSchema),
  attempt: v.optional(consultAttemptSchema),
  preview: v.optional(
    v.pipe(v.string(), v.maxBytes(CHAT_CONSULT_MAX_PREVIEW_BYTES)),
  ),
});

const chatConsultDoneWorkerSchema = v.strictObject({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  target: chatConsultWorkerTargetSchema,
  actualProvider: v.optional(v.picklist(CHAT_CONSULT_CLOUD_PROVIDERS)),
  actualModelId: consultModelIdSchema,
  desktopId: v.optional(v.pipe(v.string(), v.uuid())),
  status: v.literal(CHAT_CONSULT_WORKER_STATUS.done),
  answer: v.pipe(v.string(), v.maxLength(CHAT_CONSULT_MAX_ANSWER_CHARS)),
  usage: v.optional(chatConsultWorkerUsageSchema),
  durationMs: v.optional(consultTimestampMsSchema),
  attempt: v.optional(consultAttemptSchema),
});

const chatConsultErrorWorkerSchema = v.strictObject({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  target: chatConsultWorkerTargetSchema,
  status: v.literal(CHAT_CONSULT_WORKER_STATUS.error),
  errorCode: v.picklist([
    CHAT_CONSULT_ERROR_CODE.cancelled,
    CHAT_CONSULT_ERROR_CODE.timeout,
    CHAT_CONSULT_ERROR_CODE.providerError,
    CHAT_CONSULT_ERROR_CODE.entitlementDenied,
    CHAT_CONSULT_ERROR_CODE.unsupportedAttachment,
    CHAT_CONSULT_ERROR_CODE.emptyResponse,
    CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
    CHAT_CONSULT_ERROR_CODE.desktopBusy,
    CHAT_CONSULT_ERROR_CODE.harnessLimited,
  ]),
  message: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
  durationMs: v.optional(consultTimestampMsSchema),
  attempt: v.optional(consultAttemptSchema),
});

export const chatConsultWorkerRecordSchema = v.variant("status", [
  chatConsultWorkingWorkerSchema,
  chatConsultDoneWorkerSchema,
  chatConsultErrorWorkerSchema,
]);
export type ChatConsultWorkerRecord = v.InferOutput<
  typeof chatConsultWorkerRecordSchema
>;

const chatConsultCloudSynthesizerRecordSchema = v.strictObject({
  kind: v.literal("cloud"),
  provider: v.picklist(CHAT_CONSULT_CLOUD_PROVIDERS),
  requestedModelId: consultModelIdSchema,
  actualProvider: v.optional(v.picklist(CHAT_CONSULT_CLOUD_PROVIDERS)),
  actualModelId: v.optional(consultModelIdSchema),
});

const chatConsultLocalSynthesizerRecordSchema = v.strictObject({
  kind: v.literal("local"),
  harness: v.picklist(CHAT_CONSULT_LOCAL_HARNESSES),
  requestedModelId: consultModelIdSchema,
  actualModelId: v.optional(consultModelIdSchema),
  desktopId: v.optional(v.pipe(v.string(), v.uuid())),
});

export const chatConsultSynthesizerRecordSchema = v.variant("kind", [
  chatConsultCloudSynthesizerRecordSchema,
  chatConsultLocalSynthesizerRecordSchema,
]);
export type ChatConsultSynthesizerRecord = v.InferOutput<
  typeof chatConsultSynthesizerRecordSchema
>;

export const chatConsultActivityContentSchema = v.strictObject({
  version: v.literal(1),
  status: v.picklist([
    CHAT_CONSULT_STATUS.running,
    CHAT_CONSULT_STATUS.synthesizing,
    CHAT_CONSULT_STATUS.completed,
    CHAT_CONSULT_STATUS.failed,
    CHAT_CONSULT_STATUS.cancelled,
  ]),
  synthesizer: chatConsultSynthesizerRecordSchema,
  workers: v.pipe(
    v.array(chatConsultWorkerRecordSchema),
    v.minLength(CHAT_CONSULT_MIN_WORKERS),
    v.maxLength(CHAT_CONSULT_MAX_WORKERS),
  ),
});
export type ChatConsultActivityContent = v.InferOutput<
  typeof chatConsultActivityContentSchema
>;

export const parseChatConsultActivityContent = (
  content: unknown,
): ChatConsultActivityContent | null => {
  const parsed = v.safeParse(chatConsultActivityContentSchema, content);
  return parsed.success ? parsed.output : null;
};

/** A consult whose every participant answers on a member's computer. */
export type ChatLocalConsultRequest = ChatConsultRequest & {
  workers: ChatConsultLocalTarget[];
  synthesizer?: ChatConsultLocalTarget | undefined;
};

/**
 * True when every consult participant (and any explicit synthesizer) targets a
 * local harness, so the turn needs no cloud model or cloud provider config.
 */
export const isAllLocalConsultRequest = (
  consult: ChatConsultRequest | undefined,
): consult is ChatLocalConsultRequest =>
  consult !== undefined &&
  consult.workers.length > 0 &&
  consult.workers.every((worker) => worker.kind === "local") &&
  (consult.synthesizer === undefined || consult.synthesizer.kind === "local");

/**
 * True when a harness on the member's computer, not a cloud model, writes the
 * consult's answer: the member named one, or every participant is local.
 */
export const isLocallySynthesizedConsult = (
  consult: ChatConsultRequest | undefined,
): boolean =>
  consult?.synthesizer?.kind === "local" || isAllLocalConsultRequest(consult);

/** True when at least one consult worker or synthesizer targets a local harness. */
export const hasLocalConsultTargets = (
  consult: ChatConsultRequest | undefined,
): boolean =>
  consult !== undefined &&
  (consult.workers.some((worker) => worker.kind === "local") ||
    consult.synthesizer?.kind === "local");
