import {
  convertSchemaToJsonSchema,
  EventType,
  toolDefinition,
} from "@tanstack/ai";
import type {
  AdapterYieldChunk,
  AnyTextAdapter,
  StreamChunk,
  TokenUsage,
} from "@tanstack/ai";
import {
  Panic,
  panic,
  Result,
  TaggedError,
  UnhandledException,
} from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import {
  BYOK_MODEL_OPTIONS,
  getOutputTokenLimit,
  MODEL_TASKS,
  REASONING_EFFORTS,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock, type TestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import type { CachingDecision, OrgAIConfig } from "@/api/lib/ai-config";
import { classifyAIError, isAnticipatedAIFailure } from "@/api/lib/ai-error";
import type { AIErrorKind } from "@/api/lib/ai-error";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import {
  createTanStackAIAnalyticsCallbacks,
  type TanStackAIAnalyticsCallbacks,
} from "@/api/lib/analytics/tanstack-ai";
import { toSafeId } from "@/api/lib/branded-types";
import { buildOrganizationAIInstructionsPrompt } from "@/api/lib/chat/organization-ai-instructions";
import {
  MANAGED_PROVIDER_UNAVAILABLE_CODE,
  managedProviderUnavailable,
} from "@/api/lib/chat/provider-data-policy";
import { streamChatChunks } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  MODEL_OUTPUT_INCOMPLETE_MESSAGE,
  MODEL_RUN_ERROR_MESSAGE,
  ModelDeadlineExceededError,
  ModelOutputIncompleteError,
  ModelOutputInvalidError,
  ModelRunError,
  ModelRunUnfinishedError,
  PROVIDER_CALL_ERROR_MESSAGE,
  PROVIDER_ERROR_CODE,
  ProviderCallError,
} from "@/api/lib/errors/provider-call-error";
import {
  type GenerationHandle,
  withProviderRequest,
} from "@/api/lib/errors/provider-request";
import { PROVIDER_REQUEST_ATTEMPTS } from "@/api/lib/errors/provider-retry-policy";
import {
  ChatEmptyCompletionError,
  ChatLoopDetectedError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import {
  admitModelDispatch,
  NO_ORGANIZATION_MODEL_DISPATCH,
} from "@/api/lib/rate-limit/model-dispatch-admission";
import { StructuredOutputBudgetError } from "@/api/lib/structured-output-budget";
import {
  chatTurnOutputTokens,
  collectTanStackTextRun,
  DispatchRefusedError,
  generateTanStackChatObject,
  generateTanStackObjectForTask,
  generateTanStackTextForTask,
  mergeGenerationOptions,
  outputTokensWithinModelLimit,
  providerRequestScope,
  resolveRunModel,
  streamTanStackChatRun,
  streamTanStackObjectForTask,
  streamTanStackTextForTask,
  systemPromptsPatch,
  withGenerationDeadline,
  withRecoveredProviderStatus,
} from "@/api/lib/tanstack-ai-generate";
import {
  type ResolvedTanStackTextModel,
  tanStackModelOptionsForTask,
} from "@/api/lib/tanstack-ai-models";
import {
  projectSchemaInputJsonSchema,
  toTanStackValibotSchema,
} from "@/api/lib/tanstack-ai-schema";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  scriptedAdapterBase,
  scriptedTurnChunks,
} from "@/api/tests/helpers/chat-round-trip";
import { testOrganizationStateDb } from "@/api/tests/helpers/model-dispatch-admission";
import { openTestSend } from "@/api/tests/helpers/provider-send";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type {
  RecordingAnalytics,
  RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });
testState.setConfig("OPENROUTER_API_KEY", "test-openrouter-instance-key");

// The real `chat()` engine runs here; only the provider boundary is faked.
// Replacing the engine instead lets a fixture invent public chunk shapes the
// engine never emits (it rewrites `RUN_FINISHED.finishReason` into
// `metadata.tanstack`), so a caller can stay green against a shape production
// never sees. Every fixture below is therefore a queued *provider* run,
// replayed through a plain `AnyTextAdapter`.

type TextRunFinish = "none" | "unreasoned" | "stop" | "length";

type ProviderRun =
  | {
      type: "text";
      deltas: string[];
      finish: TextRunFinish;
      /** Cancels the caller's signal once the provider stream is exhausted. */
      abortAfter?: AbortController | undefined;
      /** The reason `abortAfter` aborts with; the platform default if unset. */
      abortReason?: unknown;
      /** What the finish reports the call consumed. */
      usage?: TokenUsage | undefined;
    }
  | {
      type: "run-error";
      code?: string | undefined;
      /** Text the run emitted before the error, as a ceiling stop does. */
      deltas?: string[] | undefined;
      message: string;
      /** What the failed call reports it consumed. */
      usage?: TokenUsage | undefined;
      /** Holds the error back until it settles, as a slow provider does. */
      heldUntil?: Promise<unknown> | undefined;
      /** Called once the provider has the request. */
      onSent?: (() => void) | undefined;
    }
  | { type: "throw"; error: unknown }
  | {
      type: "abort-then-throw";
      controller: AbortController;
      /** The reason the controller aborts with; the platform default if unset. */
      reason?: unknown;
      /** What the call rejects with; the abort reason if unset. */
      error?: unknown;
    }
  | {
      type: "object";
      object: unknown;
      raw: string;
      /** Cancels the caller's signal before the provider answers. */
      abortBefore?: AbortController | undefined;
      /** What the answer reports the call consumed. */
      usage?: TokenUsage | undefined;
    };

type ProviderRequestMethod = "chatStream" | "structuredOutput";

type CapturedProviderRequest = {
  threadId: string | undefined;
  messages: unknown;
  method: ProviderRequestMethod;
  modelOptions: unknown;
  outputSchema: unknown;
  systemPrompts: unknown;
};

// A transient failure whose stated wait outlasts the test: the request is
// still waiting when its signal fires.
const LONG_WAIT_UNAVAILABLE_BODY = JSON.stringify({
  error: { code: 503, message: "Service unavailable. Please retry in 20s." },
});

const providerRequests: CapturedProviderRequest[] = [];
const queuedRuns: ProviderRun[] = [];

const resetProvider = (): void => {
  providerRequests.length = 0;
  queuedRuns.length = 0;
};

const queueRun = (run: ProviderRun): void => {
  queuedRuns.push(run);
};

const takeRun = (): ProviderRun => {
  const run = queuedRuns.shift();
  if (!run) {
    throw new Error("Expected a queued provider run for this request.");
  }
  return run;
};

const textRun = (
  deltas: string[],
  finish: TextRunFinish = "none",
): ProviderRun => ({
  type: "text",
  deltas,
  finish,
});

// The provider stream ends and only then does the caller's signal fire: the
// chat loop leaves a cancelled run through a plain `break`, so the deltas
// already collected stand and nothing is thrown. A finish models the run
// reporting completion before the signal fires.
const cancelledTextRun = (
  deltas: string[],
  controller: AbortController,
  finish: TextRunFinish = "none",
): ProviderRun => ({ type: "text", deltas, finish, abortAfter: controller });

const abortRejectedRun = (
  controller: AbortController,
  reason?: unknown,
): ProviderRun => ({ type: "abort-then-throw", controller, reason });

// An adapter reports `code` only when its SDK exception exposes a structured
// body; leave it out to model the ones that stringify the body into the message.
const runErrorRun = ({
  code,
  deltas,
  heldUntil,
  message,
  onSent,
  usage,
}: {
  code?: string | undefined;
  deltas?: string[] | undefined;
  heldUntil?: Promise<unknown> | undefined;
  message: string;
  onSent?: (() => void) | undefined;
  usage?: TokenUsage | undefined;
}): ProviderRun => ({
  type: "run-error",
  ...(code === undefined ? {} : { code }),
  ...(deltas === undefined ? {} : { deltas }),
  ...(heldUntil === undefined ? {} : { heldUntil }),
  ...(onSent === undefined ? {} : { onSent }),
  message,
  ...(usage === undefined ? {} : { usage }),
});

const objectRun = (
  object: unknown,
  raw = JSON.stringify(object),
): ProviderRun => ({
  type: "object",
  object,
  raw,
});

// The provider answers, but the caller's signal fired while it worked: the
// chat loop drops the answer and ends the run without an error of its own.
const cancelledObjectRun = (
  object: unknown,
  controller: AbortController,
): ProviderRun => ({
  type: "object",
  object,
  raw: JSON.stringify(object),
  abortBefore: controller,
});

const throwingRun = (error: unknown): ProviderRun => ({ type: "throw", error });

/** `run` for every attempt the generation layer makes at a transient failure. */
const queueEveryAttempt = (run: ProviderRun): void => {
  for (let attempt = 0; attempt < PROVIDER_REQUEST_ATTEMPTS; attempt += 1) {
    queueRun(run);
  }
};

const PROVIDER_RUN_ID = "run-1";
const PROVIDER_THREAD_ID = "thread-1";
const PROVIDER_MESSAGE_ID = "provider-message-1";

const textRunChunks = async function* (
  run: Extract<ProviderRun, { type: "text" }>,
): AsyncIterable<StreamChunk> {
  yield {
    type: EventType.RUN_STARTED,
    runId: PROVIDER_RUN_ID,
    threadId: PROVIDER_THREAD_ID,
  } satisfies StreamChunk;
  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId: PROVIDER_MESSAGE_ID,
    role: "assistant",
  } satisfies StreamChunk;
  for (const delta of run.deltas) {
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: PROVIDER_MESSAGE_ID,
      delta,
    } satisfies StreamChunk;
  }
  yield {
    type: EventType.TEXT_MESSAGE_END,
    messageId: PROVIDER_MESSAGE_ID,
  } satisfies StreamChunk;

  switch (run.finish) {
    case "none":
      break;
    // `RUN_FINISHED` may carry no finish reason at all; the run still finished.
    case "unreasoned":
      yield {
        type: EventType.RUN_FINISHED,
        runId: PROVIDER_RUN_ID,
        threadId: PROVIDER_THREAD_ID,
      } satisfies StreamChunk;
      break;
    case "stop":
    case "length":
      yield {
        type: EventType.RUN_FINISHED,
        finishReason: run.finish,
        runId: PROVIDER_RUN_ID,
        threadId: PROVIDER_THREAD_ID,
        ...(run.usage === undefined ? {} : { usage: run.usage }),
      } satisfies StreamChunk;
      break;
    default:
      run.finish satisfies never;
      throw new TypeError(`Unhandled text run finish: ${String(run.finish)}`);
  }

  run.abortAfter?.abort(run.abortReason);
};

const providerAdapter: AnyTextAdapter = {
  kind: "text",
  name: "queued",
  model: "test-model",
  "~types": {
    providerOptions: {},
    inputModalities: ["text"],
    messageMetadataByModality: {},
    toolCapabilities: [],
    toolCallMetadata: {},
    systemPromptMetadata: undefined,
  },
  async *chatStream({ messages, modelOptions, systemPrompts, threadId }) {
    providerRequests.push({
      threadId,
      messages,
      method: "chatStream",
      modelOptions,
      outputSchema: undefined,
      systemPrompts,
    });
    const run = takeRun();
    switch (run.type) {
      case "text":
        yield* textRunChunks(run);
        return;
      case "run-error":
        yield {
          type: EventType.RUN_STARTED,
          runId: PROVIDER_RUN_ID,
          threadId: PROVIDER_THREAD_ID,
        } satisfies StreamChunk;
        if (run.deltas) {
          yield {
            type: EventType.TEXT_MESSAGE_START,
            messageId: PROVIDER_MESSAGE_ID,
            role: "assistant",
          } satisfies StreamChunk;
          for (const delta of run.deltas) {
            yield {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: PROVIDER_MESSAGE_ID,
              delta,
            } satisfies StreamChunk;
          }
          yield {
            type: EventType.TEXT_MESSAGE_END,
            messageId: PROVIDER_MESSAGE_ID,
          } satisfies StreamChunk;
        }
        run.onSent?.();
        await run.heldUntil;
        yield {
          type: EventType.RUN_ERROR,
          ...(run.code === undefined ? {} : { code: run.code }),
          message: run.message,
          runId: PROVIDER_RUN_ID,
          threadId: PROVIDER_THREAD_ID,
          ...(run.usage === undefined ? {} : { usage: run.usage }),
        } satisfies StreamChunk;
        return;
      case "abort-then-throw":
        run.controller.abort(run.reason);
        throw run.error ?? run.controller.signal.reason;
      case "throw":
        throw run.error;
      case "object":
        throw new TypeError("A structured-output run was queued for text.");
      default:
        run satisfies never;
        throw new TypeError(`Unhandled provider run: ${String(run)}`);
    }
  },
  structuredOutput: async ({ chatOptions, outputSchema }) => {
    providerRequests.push({
      threadId: chatOptions.threadId,
      messages: chatOptions.messages,
      method: "structuredOutput",
      modelOptions: chatOptions.modelOptions,
      outputSchema,
      systemPrompts: chatOptions.systemPrompts,
    });
    const run = takeRun();
    switch (run.type) {
      case "object":
        run.abortBefore?.abort();
        return {
          data: run.object,
          rawText: run.raw,
          ...(run.usage === undefined ? {} : { usage: run.usage }),
        };
      case "throw":
        throw run.error;
      case "text":
      case "run-error":
      case "abort-then-throw":
        throw new TypeError("A text run was queued for structured output.");
      default:
        run satisfies never;
        throw new TypeError(`Unhandled provider run: ${String(run)}`);
    }
  },
};

// SAFETY: `adapter` is a real `AnyTextAdapter` the engine drives exactly as it
// drives a provider; the remaining fields are bookkeeping this suite never
// routes through a provider.
const testModel = {
  adapter: providerAdapter,
  keySource: "instance",
  modelId: "test-model",
  modelOptions: {},
  provider: "openai",
} as ResolvedTanStackTextModel;

const resolveTextModel = () => testModel;

/** A dispatch check that allows its first `allowed` requests and refuses
 * the next one, recording how many requests had left at each call. */
const refusingAfter = (allowed: number) => {
  const refusal = new Error("Consent withdrawn");
  const sentAtCheck: number[] = [];
  const check = async () => {
    sentAtCheck.push(providerRequests.length);
    return await Promise.resolve(
      sentAtCheck.length > allowed ? Result.err(refusal) : Result.ok(undefined),
    );
  };
  return { check, refusal, sentAtCheck };
};
const generateTextForTestModel = async (
  options: Parameters<typeof generateTanStackTextForTask>[0],
) => await generateTanStackTextForTask({ ...options, resolveTextModel });
const generateObjectForTestModel = async <TSchema extends v.GenericSchema>(
  options: Parameters<typeof generateTanStackObjectForTask<TSchema>>[0],
) => await generateTanStackObjectForTask({ ...options, resolveTextModel });
const streamTextForTestModel = (
  options: Parameters<typeof streamTanStackTextForTask>[0],
) => streamTanStackTextForTask({ ...options, resolveTextModel });
const streamObjectForTestModel = <TSchema extends v.GenericSchema>(
  options: Parameters<typeof streamTanStackObjectForTask<TSchema>>[0],
) => streamTanStackObjectForTask({ ...options, resolveTextModel });

const noCaching = {
  enabled: false,
  reason: "org-disabled",
} satisfies CachingDecision;

/** A sink with no local expectations, so a grade is the failure's own. */
const anySink = failureSink({ event: "generation.test", expected: [] });

/**
 * A provider answer whose only surviving detail is its response body: the
 * adapter reported the status as a plain field on its SDK exception and
 * stringified the body into the message, and the engine rebuilt the run error
 * from the message alone.
 */
const providerBodyError = (status: number): Error =>
  new Error(
    JSON.stringify({
      error: {
        code: status,
        message: `The provider answered ${status}.`,
      },
    }),
  );

// The statuses a body-only failure can name, and whether each justifies a
// second attempt on the standard tier. A permanent answer (rejected
// credentials, the upstream account's billing, a model the provider retired)
// says the same thing however it is asked, so re-asking only costs a request.
const PROVIDER_BODY_SERVICE_TIER_FALLBACK_MATRIX = [
  {
    kind: "provider_credentials_rejected",
    retriesOnStandardTier: false,
    status: 401,
  },
  { kind: "provider_billing", retriesOnStandardTier: false, status: 402 },
  { kind: "model_unavailable", retriesOnStandardTier: false, status: 404 },
  { kind: "quota_exhausted", retriesOnStandardTier: true, status: 429 },
  { kind: "provider_unavailable", retriesOnStandardTier: true, status: 500 },
  { kind: "provider_unavailable", retriesOnStandardTier: true, status: 503 },
] as const satisfies readonly {
  kind: AIErrorKind;
  retriesOnStandardTier: boolean;
  status: number;
}[];

let analytics: RecordingAnalytics;
let logs: RecordingLogger;

beforeEach(() => {
  resetProvider();
  analytics = installRecordingAnalytics();
  logs = installRecordingLogger();
});

afterEach(() => {
  analytics.restore();
  logs.restore();
});

describe("TanStack AI structured output generation", () => {
  for (const path of [
    "text",
    "object",
    "text-stream",
    "object-stream",
  ] as const) {
    test(`preserves configured provider availability on ${path}`, async () => {
      const refusal = managedProviderUnavailable("openrouter");
      const objectPath = path === "object" || path === "object-stream";
      queueRun(
        objectPath
          ? throwingRun(refusal)
          : runErrorRun({
              code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
              message: refusal.message,
            }),
      );
      queueRun(
        objectPath ? objectRun({ answer: "ok" }) : textRun(["ok"], "stop"),
      );
      const options = {
        caching: noCaching,
        finishPolicy: "require-complete" as const,
        organizationId: null,
        userId: null,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        dataClass: "customer" as const,
        managedAIResidency: "eu" as const,
        orgAIConfig: null,
        prompt: "Reply with the answer.",
        task: "chat" as const,
        serviceTier: "flex" as const,
        tenantWorkspaceIds: [],
      };
      const outputSchema = v.strictObject({ answer: v.string() });
      const caught = await (async () => {
        switch (path) {
          case "text":
            await generateTextForTestModel(options);
            return;
          case "object":
            await generateObjectForTestModel({
              ...options,
              outputSchema,
            });
            return;
          case "text-stream":
            for await (const _chunk of streamTextForTestModel(options)) {
              /* consume stream */
            }
            return;
          case "object-stream":
            for await (const _chunk of streamObjectForTestModel({
              ...options,
              outputSchema,
            })) {
              /* consume stream */
            }
            return;
          default:
            path satisfies never;
            break;
        }
      })().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(caught).toMatchObject({
        status: 503,
        code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
        message: PROVIDER_CALL_ERROR_MESSAGE,
      });
      expect(classifyAIError(caught)).toBe("model_unavailable");
      expect(providerRequests).toHaveLength(1);
    });
  }

  test("converts Valibot schemas into TanStack JSON-schema-compatible schemas", () => {
    const tanStackSchema = toTanStackValibotSchema(
      v.strictObject({ answer: v.string() }),
    );

    const jsonSchema = convertSchemaToJsonSchema(tanStackSchema);

    if (!jsonSchema) {
      throw new TypeError("Expected TanStack to convert the schema.");
    }
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.properties).toHaveProperty("answer");
  });

  test("keeps trim normalization outside the provider JSON schema", () => {
    const rawSchema = v.strictObject({
      answer: v.pipe(v.string(), v.trim(), v.minLength(1)),
    });
    const tanStackSchema = toTanStackValibotSchema(rawSchema);

    const jsonSchema = convertSchemaToJsonSchema(tanStackSchema);

    if (!jsonSchema) {
      throw new TypeError("Expected TanStack to convert the schema.");
    }
    expect(jsonSchema.properties?.["answer"]).toEqual({
      minLength: 1,
      type: "string",
    });
    expect(v.parse(rawSchema, { answer: "  normalized  " })).toEqual({
      answer: "normalized",
    });
  });

  test("still rejects unsupported output transformations", () => {
    const tanStackSchema = toTanStackValibotSchema(
      v.pipe(v.string(), v.toLowerCase()),
    );

    expect(() => convertSchemaToJsonSchema(tanStackSchema)).toThrow(
      'The "to_lower_case" action cannot be converted to JSON Schema.',
    );
  });

  test("rejects unknown JSON Schema targets instead of silently changing drafts", () => {
    const tanStackSchema = toTanStackValibotSchema(v.string());

    expect(() =>
      tanStackSchema["~standard"].jsonSchema.input({
        target: "future-draft",
      }),
    ).toThrow("Unsupported JSON Schema target: future-draft");
  });

  test("projects plain JSON schemas even when they contain a standard-looking key", () => {
    const schema = projectSchemaInputJsonSchema(
      {
        type: "object",
        "~standard": {},
        propertyNames: { type: "string" },
        properties: {
          mode: { enum: ["auto", null] },
        },
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({
      type: "object",
      properties: {
        mode: { enum: ["auto"], nullable: true },
      },
    });
  });

  test("passes converted Valibot schemas to TanStack object generation", async () => {
    queueRun(objectRun({ answer: "ok" }));
    const rawSchema = v.strictObject({ answer: v.string() });

    const result = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: rawSchema,
      prompt: "Extract the answer.",
      task: "pdf",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    });

    expect(result).toEqual({ answer: "ok" });
    // The engine converts the Standard Schema before the provider sees it, so
    // conversion is asserted on the JSON Schema the provider is handed rather
    // than on the wrapper handed to `chat()`.
    const captured = onlyProviderRequest();
    expect(captured.method).toBe("structuredOutput");
    expect(captured.outputSchema).not.toBe(rawSchema);
    expectProviderJsonSchema(captured.outputSchema);
  });

  test("passes converted Valibot schemas to TanStack streaming object generation", async () => {
    const rawSchema = v.strictObject({ answer: v.string() });
    queueRun(objectRun({ answer: "ok" }, '{"answer":"ok"}'));

    const events = [];
    for await (const event of streamObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: rawSchema,
      prompt: "Extract the answer.",
      task: "pdf",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    })) {
      events.push(event);
    }

    // Streaming is not visible at the provider boundary (both structured paths
    // land on `structuredOutput`); the caller-visible partial/complete pair is
    // what only the streaming path produces, so it carries that assertion.
    expect(events).toEqual([
      {
        delta: '{"answer":"ok"}',
        partial: { answer: "ok" },
        raw: '{"answer":"ok"}',
        type: "partial",
      },
      {
        object: { answer: "ok" },
        raw: '{"answer":"ok"}',
        type: "complete",
      },
    ]);
    const captured = onlyProviderRequest();
    expect(captured.outputSchema).not.toBe(rawSchema);
    expectProviderJsonSchema(captured.outputSchema);
  });

  // The test model is an OpenAI one, so the schema has to clear the widest
  // budget in the table. Every provider's budget is enforced at the same seam.
  const overBudgetSchema = () =>
    v.strictObject(
      Object.fromEntries(
        Array.from({ length: 600 }, (_, index) => [
          `field_${index}`,
          v.pipe(
            v.string(),
            v.description(
              `Field ${index}: ${"a long instruction repeated to inflate the projected schema. ".repeat(3)}`,
            ),
          ),
        ]),
      ),
    );

  test("refuses an over-budget structured-output schema before it reaches the provider", async () => {
    const failure = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: overBudgetSchema(),
      prompt: "Extract the answer.",
      task: "pdf",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(StructuredOutputBudgetError);
    expect(String(failure)).toContain("exceeds the openai budget");
    expect(providerRequests).toHaveLength(0);
  });

  test("refuses an over-budget structured-output schema before it starts streaming", async () => {
    const events: unknown[] = [];
    const drain = async () => {
      for await (const event of streamObjectForTestModel({
        caching: noCaching,
        organizationId: null,
        userId: null,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        dataClass: "customer",
        managedAIResidency: "eu",
        orgAIConfig: null,
        outputSchema: overBudgetSchema(),
        prompt: "Extract the answer.",
        task: "pdf",
        serviceTier: "standard",
        tenantWorkspaceIds: [],
      })) {
        events.push(event);
      }
    };

    const failure = await drain().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(StructuredOutputBudgetError);
    expect(String(failure)).toContain("exceeds the openai budget");
    expect(events).toEqual([]);
    expect(providerRequests).toHaveLength(0);
  });

  test("validates final objects with the original Valibot schema", async () => {
    queueRun(objectRun({ answer: 123 }));

    const validationFailure = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "pdf",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(validationFailure).toBeDefined();
  });

  test("keeps call-site temperature out of fixed-sampling Anthropic requests", () => {
    // SAFETY: mergeGenerationOptions only reads provider/modelOptions/modelId.
    // The adapter is irrelevant for this pure option-merge test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "claude-opus-4-8",
      modelOptions: {},
      provider: "anthropic",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: noCaching,
      maxOutputTokens: 1000,
      model,
      serviceTier: "standard",
      temperature: 0,
    });

    expect(options).toEqual({ max_tokens: 1000 });
  });

  test("keeps call-site temperature out of Anthropic thinking requests", () => {
    // Anthropic extended thinking rejects temperature modifications
    // even on models that accept temperature otherwise
    // (claude-sonnet-4-6). The builder deliberately omits temperature
    // for the reasoning task, and the merge must not re-add the
    // caller's value on top of `thinking`.
    // SAFETY: mergeGenerationOptions only reads provider/modelOptions/modelId.
    // The adapter is irrelevant for this pure option-merge test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "claude-sonnet-4-6",
      modelOptions: { thinking: { type: "adaptive" } },
      provider: "anthropic",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: noCaching,
      maxOutputTokens: 1000,
      model,
      serviceTier: "standard",
      temperature: 0,
    });

    expect(options).toEqual({
      max_tokens: 1000,
      thinking: { type: "adaptive" },
    });
  });

  test("reserves the Anthropic thinking budget on top of the output allowance", () => {
    // The budget form spends reasoning and visible output from one
    // `max_tokens`, and `budget_tokens` must stay below it. The caller's
    // allowance sizes the reply alone, so the reservation is added to it:
    // forwarding the allowance on its own both starves the reply and, below
    // the budget, describes a request Anthropic cannot serve.
    // SAFETY: mergeGenerationOptions only reads provider/modelOptions/modelId.
    // The adapter is irrelevant for this pure option-merge test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "claude-haiku-4-5-20251001",
      modelOptions: { thinking: { type: "enabled", budget_tokens: 10_000 } },
      provider: "anthropic",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: noCaching,
      maxOutputTokens: 1800,
      model,
      serviceTier: "standard",
      temperature: undefined,
    });

    expect(options).toEqual({
      max_tokens: 11_800,
      thinking: { type: "enabled", budget_tokens: 10_000 },
    });
  });

  test("keeps a chat turn's whole Anthropic request within the model's output limit", () => {
    // SAFETY: the helpers read only provider/modelOptions/modelId.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "claude-haiku-4-5-20251001",
      modelOptions: { thinking: { type: "enabled", budget_tokens: 10_000 } },
      provider: "anthropic",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: noCaching,
      maxOutputTokens: chatTurnOutputTokens(model),
      model,
      serviceTier: "standard",
      temperature: undefined,
    });

    const limit = getOutputTokenLimit(model.modelId) ?? 0;
    // The fixture must reach the fault: a listed model whose limit exceeds
    // the thinking budget, so the reservation is taken out of it.
    expect(limit).toBeGreaterThan(10_000);
    expect(chatTurnOutputTokens(model)).toBe(limit - 10_000);
    expect(options).toMatchObject({ max_tokens: limit });
  });

  test("leaves a model the catalog does not list to the provider's output default", () => {
    // SAFETY: the helpers read only provider/modelOptions/modelId.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "a-deployment-override-no-catalog-lists",
      modelOptions: {},
      provider: "openai",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: noCaching,
      maxOutputTokens: chatTurnOutputTokens(model),
      model,
      serviceTier: "standard",
      temperature: undefined,
    });

    expect(chatTurnOutputTokens(model)).toBeUndefined();
    expect(options).not.toHaveProperty("max_output_tokens");
    expect(logs.at("WARN")).toEqual([]);
  });

  test("clamps and reports a thinking budget that leaves no room for the reply", () => {
    // SAFETY: the helpers read only provider/modelOptions/modelId.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "claude-haiku-4-5-20251001",
      modelOptions: {
        thinking: { type: "enabled", budget_tokens: 1_000_000 },
      },
      provider: "anthropic",
    } as ResolvedTanStackTextModel;
    const limit = getOutputTokenLimit(model.modelId);
    // The fixture must reach the fault: the budget exceeds the model's limit.
    expect(limit).toBeLessThan(1_000_000);

    const allowance = chatTurnOutputTokens(model);
    expect(allowance).toBe(1);
    // No request of this budget fits the limit: Anthropic needs `max_tokens`
    // above the budget, so the smallest it accepts is sent, and reported.
    expect(
      mergeGenerationOptions({
        caching: noCaching,
        maxOutputTokens: allowance,
        model,
        serviceTier: "standard",
        temperature: undefined,
      }),
    ).toMatchObject({ max_tokens: 1_000_001 });
    expect(
      logs.at("WARN").map((record) => ({
        message: record.message,
        limit: record.attributes?.["ai.output_limit"],
        reservation: record.attributes?.["ai.thinking_reservation"],
      })),
    ).toEqual([
      {
        message: "tanstack_ai.output_allowance_clamped",
        limit,
        reservation: 1_000_000,
      },
    ]);
  });

  test("enables OpenAI prompt caching without sending a model-specific retention value", () => {
    // SAFETY: mergeGenerationOptions only reads provider/modelOptions/modelId.
    // The adapter is irrelevant for this pure option-merge regression test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "gpt-5.5",
      modelOptions: {},
      provider: "openai",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: {
        enabled: true,
        scopeKey: "organization:contract-probe",
        ttl: "5m",
      },
      maxOutputTokens: 1000,
      model,
      serviceTier: "standard",
      temperature: 0,
    });

    expect(options).toEqual({
      max_output_tokens: 1000,
      prompt_cache_key:
        "106a444562569784437b331c30f0edcfa70367d5e744cdba050d7234d6ee197c",
      service_tier: "default",
    });
    // gpt-5.5 rejects sampling overrides; the caller temperature
    // is suppressed by the capability gate.
    expect(options).not.toHaveProperty("temperature");
    expect(options).not.toHaveProperty("prompt_cache_retention");
  });

  test("maps OpenRouter controls to the Chat Completions request shape", () => {
    // SAFETY: mergeGenerationOptions only reads provider/modelOptions/modelId.
    // The adapter is irrelevant for this pure option-merge regression test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      modelId: "google/gemini-3.5-flash",
      modelOptions: { temperature: 0 },
      provider: "openrouter",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: {
        enabled: true,
        scopeKey: "organization:contract-probe",
        ttl: "5m",
      },
      maxOutputTokens: 1000,
      model,
      serviceTier: "flex",
      temperature: 0,
    });

    expect(options).toEqual({
      // The model reasons by default, so its reasoning is reserved on top of
      // the reply's allowance.
      maxCompletionTokens: 1000 + 8192,
      serviceTier: "flex",
      temperature: 0,
    });
    expect(options).not.toHaveProperty("maxOutputTokens");
    expect(options).not.toHaveProperty("promptCacheKey");
    expect(options).not.toHaveProperty("sessionId");
  });

  describe("a short reply's allowance on a reasoning model", () => {
    // Gemini, OpenAI and OpenRouter count reasoning inside the one output
    // ceiling. A fast-role Gemini runs at its lowest level, `LOW`, which by
    // itself outspends a 200-token reply: without the reservation the run
    // stops at the ceiling before the answer starts.
    const SHORT_REPLY = 200;
    const ceilingFor = (
      provider: "google" | "openai" | "openrouter",
      modelId: string,
    ) => {
      const common = {
        adapter: providerAdapter,
        keySource: "byok",
        modelId,
      } as const;
      const model = (() => {
        switch (provider) {
          case "google":
            return {
              ...common,
              modelOptions: tanStackModelOptionsForTask({
                modelId,
                organizationId: null,
                provider,
                task: "short-text",
              }),
              provider,
            } satisfies ResolvedTanStackTextModel;
          case "openai":
            return {
              ...common,
              modelOptions: tanStackModelOptionsForTask({
                modelId,
                organizationId: null,
                provider,
                task: "short-text",
              }),
              provider,
            } satisfies ResolvedTanStackTextModel;
          case "openrouter":
            return {
              ...common,
              modelOptions: tanStackModelOptionsForTask({
                modelId,
                organizationId: null,
                provider,
                task: "short-text",
              }),
              provider,
            } satisfies ResolvedTanStackTextModel;
          default:
            provider satisfies never;
            throw new Panic({ message: "Unsupported TanStack AI provider" });
        }
      })();
      const options: object = mergeGenerationOptions({
        caching: noCaching,
        maxOutputTokens: SHORT_REPLY,
        model,
        serviceTier: "standard",
        temperature: undefined,
      });
      if ("maxOutputTokens" in options) {
        return options.maxOutputTokens;
      }
      if ("maxCompletionTokens" in options) {
        return options.maxCompletionTokens;
      }
      return "max_output_tokens" in options
        ? options.max_output_tokens
        : undefined;
    };

    test("Gemini reserves its thinking level on top of the reply", () => {
      expect(ceilingFor("google", "gemini-3.8-flash")).toBe(SHORT_REPLY + 4096);
    });

    test("OpenRouter reserves the reasoning effort it sends", () => {
      expect(ceilingFor("openrouter", "google/gemini-3.8-flash")).toBe(
        SHORT_REPLY + 4096,
      );
    });

    test("a model the catalog does not list keeps the reply's allowance", () => {
      expect(ceilingFor("google", "stella-no-such-model")).toBe(SHORT_REPLY);
    });

    test("the reservation never lifts a request past the model's limit", () => {
      const limit = getOutputTokenLimit("gemini-3.8-flash") ?? 0;
      expect(limit).toBeGreaterThan(0);
      const model = {
        adapter: providerAdapter,
        keySource: "byok",
        modelId: "gemini-3.8-flash",
        modelOptions: tanStackModelOptionsForTask({
          modelId: "gemini-3.8-flash",
          organizationId: null,
          provider: "google",
          task: "short-text",
        }),
        provider: "google",
      } satisfies ResolvedTanStackTextModel;
      expect(
        mergeGenerationOptions({
          caching: noCaching,
          maxOutputTokens: limit,
          model,
          serviceTier: "standard",
          temperature: undefined,
        }),
      ).toMatchObject({ maxOutputTokens: limit });
    });
  });

  test("forwards deferred service tiers to Gemini requests", () => {
    // SAFETY: mergeGenerationOptions only reads provider/modelOptions/modelId.
    // The adapter is irrelevant for this pure option-merge test.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- focused pure helper test
    const model = {
      adapter: {},
      keySource: "instance",
      // A catalogued id: caller temperature only survives the
      // capability gate for models with declared support.
      modelId: "gemini-3.1-pro-preview",
      modelOptions: { temperature: 0 },
      provider: "google",
    } as ResolvedTanStackTextModel;

    const options = mergeGenerationOptions({
      caching: noCaching,
      maxOutputTokens: 1000,
      model,
      serviceTier: "batch",
      temperature: 0,
    });

    expect(options).toEqual({
      maxOutputTokens: 1000,
      serviceTier: "flex",
      temperature: 0,
    });
  });

  // `chat({ outputSchema })` wraps the adapter's error (`new Error(message,
  // { cause: providerError })`), so the retry predicate has to read the status
  // one `cause` down. The engine mock this suite used to install returned the
  // provider error unwrapped, which hid the dead fallback.
  test("retries a deferred OpenAI object generation the engine wrapped with the standard tier", async () => {
    const apiError = Object.assign(new Error("OpenAI flex tier unavailable"), {
      isRetryable: true,
      statusCode: 429,
    });
    queueRun(throwingRun(apiError));
    queueRun(objectRun({ answer: "ok" }));

    const result = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "chat",
      serviceTier: "flex",
      tenantWorkspaceIds: [],
    });

    expect(result).toEqual({ answer: "ok" });
    expect(providerRequests).toHaveLength(2);
    expect(providerRequests[0]?.threadId).toEqual(expect.any(String));
    expect(providerRequests[1]?.threadId).toBe(providerRequests[0]?.threadId);
    expect(providerRequests[0]?.modelOptions).toMatchObject({
      service_tier: "flex",
    });
    expect(providerRequests[1]?.modelOptions).toMatchObject({
      service_tier: "default",
    });
  });

  test("a dispatch check refusing the standard-tier retry sends nothing more and keeps its own error", async () => {
    const apiError = Object.assign(new Error("OpenAI flex tier unavailable"), {
      isRetryable: true,
      statusCode: 429,
    });
    queueRun(throwingRun(apiError));
    queueRun(objectRun({ answer: "ok" }));
    const gate = refusingAfter(1);

    const caught = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "chat",
      serviceTier: "flex",
      tenantWorkspaceIds: [],
      beforeEachDispatch: gate.check,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(DispatchRefusedError);
    expect(caught).toMatchObject({ refusal: gate.refusal });
    expect(gate.sentAtCheck).toEqual([0, 1]);
    expect(providerRequests).toHaveLength(1);
  });

  test("rejects a cancelled object run as a cancelled generation", async () => {
    const controller = new AbortController();
    queueRun(cancelledObjectRun({ answer: "yes" }, controller));

    const caught = await generateObjectForTestModel({
      abortSignal: controller.signal,
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    expect(isAnticipatedAIFailure(caught, classifyAIError(caught))).toBe(true);
    expect(
      gradeFailure(
        readEvidence(caught),
        failureSink({ event: "generation.test", expected: [] }),
      ),
    ).toMatchObject({
      reason: "generation_cancelled",
      grade: "anticipated",
    });
  });

  test("does not retry non-retryable deferred OpenAI generation errors", async () => {
    const apiError = Object.assign(new Error("OpenAI request rejected"), {
      isRetryable: false,
      statusCode: 400,
    });
    queueRun(throwingRun(apiError));

    const caught = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "chat",
      serviceTier: "flex",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({
      message: PROVIDER_CALL_ERROR_MESSAGE,
      providerStatus: 400,
    });
    expect(providerRequests).toHaveLength(1);
  });

  // An adapter whose SDK exception reports the status as a plain field and
  // stringifies the response body into the message keeps neither once the
  // engine rebuilds the run error: the body in the message is the only
  // evidence left of what the provider answered. The streaming seam recovers
  // it, so this one has to as well; otherwise quota, billing, retired model
  // and outage all reach the classifier as one unnamed failure.
  test("classifies a generated object's failure whose only detail is the provider body", async () => {
    queueEveryAttempt(
      throwingRun(
        new Error(
          JSON.stringify({
            error: {
              code: 429,
              message: "Resource has been exhausted.",
              status: "RESOURCE_EXHAUSTED",
            },
          }),
        ),
      ),
    );

    const caught = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    expect(classifyAIError(caught)).toBe("quota_exhausted");
    expect(isAnticipatedAIFailure(caught, classifyAIError(caught))).toBe(true);
  });

  test("leaves a generated object's plain-text failure unclassified", async () => {
    const providerError = new Error("The model is currently overloaded.");
    queueRun(throwingRun(providerError));

    const caught = await generateObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(ModelRunError);
    expect(caught).toMatchObject({ message: MODEL_RUN_ERROR_MESSAGE });
    expect(classifyAIError(caught)).toBe("unknown");
  });

  // A body-only failure reaches the service-tier retry predicate wrapped in
  // the 502 `HandlerError` the recovery above built for it. That 502 is this
  // service's own wrapper, not the provider's answer, so a predicate reading
  // it grades every permanent failure as a server error and spends a second
  // provider call on the standard tier to be told the same thing. The
  // provider's status is one `cause` down; the retry is decided on that, which
  // makes the decision agree with the name the same failure is given.
  for (const {
    kind,
    retriesOnStandardTier,
    status,
  } of PROVIDER_BODY_SERVICE_TIER_FALLBACK_MATRIX) {
    test(`${retriesOnStandardTier ? "retries" : "does not retry"} a deferred OpenAI object generation whose provider body is ${status}`, async () => {
      // Queued for every request a retried row can make (the deferred tier,
      // then each attempt on the standard tier), so the rows differ only in
      // how many provider calls happened, never in whether the run failed.
      for (
        let request = 0;
        request <= PROVIDER_REQUEST_ATTEMPTS;
        request += 1
      ) {
        queueRun(throwingRun(providerBodyError(status)));
      }

      const caught = await generateObjectForTestModel({
        caching: noCaching,
        organizationId: null,
        userId: null,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        dataClass: "customer",
        managedAIResidency: "eu",
        orgAIConfig: null,
        outputSchema: v.strictObject({ answer: v.string() }),
        prompt: "Extract the answer.",
        task: "chat",
        serviceTier: "flex",
        tenantWorkspaceIds: [],
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(classifyAIError(caught)).toBe(kind);
      // A transient failure moves the request to the standard tier at once,
      // and the standard request is the one the generation layer retries.
      expect(providerRequests).toMatchObject(
        retriesOnStandardTier
          ? [
              { modelOptions: { service_tier: "flex" } },
              ...Array.from({ length: PROVIDER_REQUEST_ATTEMPTS }, () => ({
                modelOptions: { service_tier: "default" },
              })),
            ]
          : [{ modelOptions: { service_tier: "flex" } }],
      );
      expect(providerRequests).toHaveLength(
        retriesOnStandardTier ? PROVIDER_REQUEST_ATTEMPTS + 1 : 1,
      );
    });
  }

  test("retries deferred structured streams after control-only chunks", async () => {
    queueRun(
      throwingRun(
        Object.assign(new Error("OpenAI flex tier unavailable"), {
          isRetryable: true,
          statusCode: 429,
        }),
      ),
    );
    queueRun(objectRun({ answer: "ok" }, '{"answer":"ok"}'));

    const events = [];
    for await (const event of streamObjectForTestModel({
      caching: noCaching,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      outputSchema: v.strictObject({ answer: v.string() }),
      prompt: "Extract the answer.",
      task: "pdf",
      serviceTier: "flex",
      tenantWorkspaceIds: [],
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        delta: '{"answer":"ok"}',
        partial: { answer: "ok" },
        raw: '{"answer":"ok"}',
        type: "partial",
      },
      {
        object: { answer: "ok" },
        raw: '{"answer":"ok"}',
        type: "complete",
      },
    ]);
    expect(providerRequests).toHaveLength(2);
    expect(providerRequests[0]?.threadId).toEqual(expect.any(String));
    expect(providerRequests[1]?.threadId).toBe(providerRequests[0]?.threadId);
    expect(providerRequests[0]?.modelOptions).toMatchObject({
      service_tier: "flex",
    });
    expect(providerRequests[1]?.modelOptions).toMatchObject({
      service_tier: "default",
    });
  });
});

// Every non-chat model call in the API dispatches through this module, so the
// guard has to run here rather than at each of the ~25 call sites. These pin
// the wiring against the real guard: the fake adapter records exactly what a
// provider would have received.
describe("TanStack AI model-ingress guard", () => {
  const tenantWorkspaceId = toSafeId<"workspace">(
    "0dc54d0c-10d7-501d-897e-e801dbd0998c",
  );
  const publicDecisionId = "7c0f7d51-70a4-4d64-9f0e-0a4d64e9911b";

  test("redacts tenant ids out of the dispatched messages", async () => {
    queueRun(textRun(["ok"], "stop"));

    await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: `Summarize https://my.stll.app/workspaces/${tenantWorkspaceId}/matters and decision ${publicDecisionId}`,
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [tenantWorkspaceId],
    });

    const dispatched = JSON.stringify(onlyProviderRequest().messages);
    expect(dispatched).not.toContain(tenantWorkspaceId);
    expect(dispatched).toContain("[internal-id-removed]");
    // Membership-exact: a public decision id is not a tenant id.
    expect(dispatched).toContain(publicDecisionId);
    // Routine redaction hits log; only server-built surfaces still capture.
    expect(analytics.exceptions()).toEqual([]);
    expect(
      logs.at("WARN").map((record) => ({
        message: record.message,
        surface: record.attributes?.["surface"],
      })),
    ).toEqual([
      { message: "chat.model_ingress_redacted", surface: "messages" },
    ]);
  });

  test("a text request runs the caller's dispatch check first and a refusal sends nothing", async () => {
    const options = {
      caching: noCaching,
      finishPolicy: "require-complete" as const,
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer" as const,
      managedAIResidency: "eu" as const,
      orgAIConfig: null,
      prompt: "Summarize.",
      task: "chat" as const,
      serviceTier: "standard" as const,
      tenantWorkspaceIds: [],
    };
    queueRun(textRun(["ok"], "stop"));
    const sentBeforeCheck: number[] = [];
    expect(
      await generateTextForTestModel({
        ...options,
        beforeEachDispatch: async () => {
          sentBeforeCheck.push(providerRequests.length);
          return await Promise.resolve(Result.ok(undefined));
        },
      }),
    ).toBe("ok");
    expect(sentBeforeCheck).toEqual([0]);

    resetProvider();
    queueRun(textRun(["ok"], "stop"));
    const refusal = new Error("Consent withdrawn");
    const caught = await generateTextForTestModel({
      ...options,
      beforeEachDispatch: async () =>
        await Promise.resolve(Result.err(refusal)),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    // The run may wrap what the check threw; nothing reached the provider.
    expect(caught).toBeInstanceOf(Error);
    expect(providerRequests).toEqual([]);
  });

  test("leaves a request without tenant ids untouched and silent", async () => {
    queueRun(textRun(["ok"], "stop"));

    await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: `Summarize decision ${publicDecisionId}`,
      task: "chat",
      serviceTier: "standard",
      system: "You are stella.",
      tenantWorkspaceIds: [tenantWorkspaceId],
    });

    const captured = onlyProviderRequest();
    expect(JSON.stringify(captured.messages)).toContain(publicDecisionId);
    expect(JSON.stringify(captured.messages)).not.toContain(
      "[internal-id-removed]",
    );
    expect(captured.systemPrompts).toEqual(["You are stella."]);
    expect(analytics.exceptions()).toEqual([]);
    expect(logs.at("WARN")).toEqual([]);
  });

  test("redacts an untrusted-embedding system prompt, fails closed on a server-built one", async () => {
    queueRun(textRun(["ok"], "stop"));

    await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Draft it.",
      task: "chat",
      serviceTier: "standard",
      system: `Document context: workspace ${tenantWorkspaceId}`,
      tenantWorkspaceIds: [tenantWorkspaceId],
    });

    expect(onlyProviderRequest().systemPrompts).toEqual([
      "Document context: workspace [internal-id-removed]",
    ]);
    // Routine redaction hits log; only server-built surfaces still capture.
    expect(analytics.exceptions()).toEqual([]);
    expect(
      logs.at("WARN").map((record) => ({
        message: record.message,
        surface: record.attributes?.["surface"],
      })),
    ).toEqual([
      {
        message: "chat.model_ingress_redacted",
        surface: "system-prompt-mixed",
      },
    ]);

    resetProvider();
    queueRun(textRun(["ok"], "stop"));
    const serverBuiltFailure = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Draft it.",
      task: "chat",
      serviceTier: "standard",
      system: `Server scaffold naming ${tenantWorkspaceId}`,
      systemPromptOrigin: "server-built",
      tenantWorkspaceIds: [tenantWorkspaceId],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    // Fail closed: the request never reached the provider.
    expect(serverBuiltFailure).toBeDefined();
    expect(providerRequests).toHaveLength(0);
    // A server-built surface embedding a tenant id is a defect, so it is
    // captured under the guard's source rather than only logged.
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        "error.class": "TelemetryError",
        source: "model-ingress-guard",
        surface: "system-prompt",
      },
    ]);
  });
});

describe("model dispatch within its admitted action", () => {
  const organizationId = toSafeId<"organization">("org_dispatch_lifetime");
  const dispatchOptions = {
    caching: noCaching,
    finishPolicy: "require-complete",
    organizationId,
    userId: null,
    dataClass: "customer",
    managedAIResidency: "eu",
    orgAIConfig: null,
    prompt: "Rewrite it.",
    task: "chat",
    serviceTier: "standard",
    tenantWorkspaceIds: [],
  } as const;

  test("cancels a dispatch whose admission loses its lease, though the caller passed no signal", async () => {
    const lease = new AbortController();
    queueRun(cancelledTextRun(["half an ans"], lease));

    const caught = await admitModelDispatch({
      organizationId,
      userId: null,
      actionKind: "document-reviews.background",
      organizationStateDb: testOrganizationStateDb,
      signal: lease.signal,
      run: async (admission) =>
        await generateTextForTestModel({ ...dispatchOptions, admission }),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(lease.signal.aborted).toBe(true);
    expect(caught).toMatchObject({ status: 502 });
    expect(
      gradeFailure(
        readEvidence(caught),
        failureSink({ event: "generation.test", expected: [] }),
      ),
    ).toMatchObject({ reason: "generation_cancelled" });
  });

  test("refuses a dispatch on a proof that outlived its admitted run", async () => {
    const escapedResult = await admitModelDispatch({
      organizationId,
      userId: null,
      actionKind: "templates.fill",
      organizationStateDb: testOrganizationStateDb,
      signal: new AbortController().signal,
      run: async (admission) => await Promise.resolve(admission),
    });
    const escaped = escapedResult.unwrap();
    expect(escaped.signal.aborted).toBe(true);
    queueRun(textRun(["never sent"]));

    const outlived = "Model dispatch outlived the action that admitted it";
    expect(
      await rejectionOf(
        generateTextForTestModel({ ...dispatchOptions, admission: escaped }),
      ),
    ).toHaveProperty("message", expect.stringContaining(outlived));
    const stream = streamTextForTestModel({
      ...dispatchOptions,
      admission: escaped,
    });
    expect(
      await rejectionOf(stream[Symbol.asyncIterator]().next()),
    ).toHaveProperty("message", expect.stringContaining(outlived));
    expect(providerRequests).toHaveLength(0);
  });

  // The lease ends while a chat run waits to resend its failed send: the
  // wait ends with it, though the caller passed no signal, and nothing is
  // sent again.
  test("a lost admission ends a chat run's wait to resend", async () => {
    const lease = new AbortController();
    const sent = Promise.withResolvers<undefined>();
    queueRun(
      runErrorRun({
        message: LONG_WAIT_UNAVAILABLE_BODY,
        onSent: () => {
          sent.resolve(undefined);
        },
      }),
    );

    const ended = admitModelDispatch({
      organizationId,
      userId: null,
      actionKind: "document-reviews.background",
      organizationStateDb: testOrganizationStateDb,
      signal: lease.signal,
      run: async (admission) =>
        await collectTanStackTextRun({
          threadId: "test-thread",
          admission,
          userId: null,
          model: testModel,
          adapter: testModel.adapter,
          messages: [{ role: "user", content: "Hello" }],
        }),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    // From the send's failure to the wait is promise work only; the wait
    // is a timer, so the next turn of the event loop finds the run in it.
    await sent.promise;
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    lease.abort();

    expect(
      gradeFailure(
        readEvidence(await ended),
        failureSink({ event: "generation.test", expected: [] }),
      ),
    ).toMatchObject({ reason: "generation_cancelled" });
    expect(providerRequests).toHaveLength(1);
  });
});

describe("TanStack AI text generation", () => {
  test("rejects incomplete output when complete generation is required", async () => {
    queueRun(textRun(["partial"], "length"));

    const caught = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Rewrite it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    expect(caught).toBeInstanceOf(ModelOutputIncompleteError);
    expect(classifyAIError(caught)).toBe("output_incomplete");
  });

  // The output-ceiling stop reaches the engine as a `RUN_ERROR` on more than
  // one adapter, and `testModel` is not the provider that shape was first seen
  // on: normalizing only the adapters named for it leaves the same truncated
  // answer returned on one provider and raised as a failure on the next.
  test("accepts a ceiling stop as the length finish an output-ceiling caller allows", async () => {
    queueRun(
      runErrorRun({
        code: "max_tokens",
        deltas: ["as far as it got"],
        message: "The response hit the output ceiling.",
      }),
    );

    expect(
      await generateTextForTestModel({
        caching: noCaching,
        finishPolicy: "allow-output-ceiling",
        organizationId: null,
        userId: null,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        dataClass: "customer",
        managedAIResidency: "eu",
        orgAIConfig: null,
        prompt: "Recap it.",
        task: "chat",
        serviceTier: "standard",
        tenantWorkspaceIds: [],
      }),
    ).toBe("as far as it got");
  });

  // Reading the stop as a finish must not promote a truncated answer into a
  // whole one: the run is graded, not excused.
  test("still rejects a ceiling stop when a whole answer is required", async () => {
    queueRun(
      runErrorRun({
        code: "max_tokens",
        deltas: ["as far as it got"],
        message: "The response hit the output ceiling.",
      }),
    );

    const caught = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Recap it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    // Named as the incomplete answer it is, never left unclassified.
    expect(caught).toBeInstanceOf(ModelOutputIncompleteError);
    expect(caught).toMatchObject({
      message: MODEL_OUTPUT_INCOMPLETE_MESSAGE,
      status: 502,
    });
    expect(classifyAIError(caught)).toBe("output_incomplete");
    expect(gradeFailure(readEvidence(caught), anySink).reason).toBe(
      "model_output_incomplete",
    );
  });

  test("names a cancelled run as cancelled, not as an unfinished answer", async () => {
    const controller = new AbortController();
    queueRun(cancelledTextRun(["half an ans"], controller));

    const caught = await generateTextForTestModel({
      abortSignal: controller.signal,
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Rewrite it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    // The 502 is what the caller answers with; the cause is what keeps a
    // failure sink from grading a caller-requested cancellation as a defect.
    expect(isAnticipatedAIFailure(caught, classifyAIError(caught))).toBe(true);
    // The failure owner reads the helper's own classification of the 502.
    expect(
      gradeFailure(
        readEvidence(caught),
        failureSink({ event: "generation.test", expected: [] }),
      ),
    ).toMatchObject({
      reason: "generation_cancelled",
      grade: "anticipated",
      rule: "brand",
    });
  });

  test("classifies an abort rejection from a cancelled run as anticipated", async () => {
    const controller = new AbortController();
    queueRun(abortRejectedRun(controller));

    const caught = await generateTextForTestModel({
      abortSignal: controller.signal,
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Rewrite it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    expect(isAnticipatedAIFailure(caught, classifyAIError(caught))).toBe(true);
  });

  test("keeps the output of a run that finished before the cancellation", async () => {
    const controller = new AbortController();
    queueRun(cancelledTextRun(["a whole answer"], controller, "stop"));

    const output = await generateTextForTestModel({
      abortSignal: controller.signal,
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Rewrite it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    });

    expect(output).toBe("a whole answer");
  });

  // A reported finish, even one without a reason, means the run completed
  // before the signal fired: it is graded on that finish, never as cancelled.
  test("grades a run that finished without a reason before the cancellation on its finish", async () => {
    const controller = new AbortController();
    queueRun(cancelledTextRun(["a whole answer"], controller, "unreasoned"));

    const caught = await generateTextForTestModel({
      abortSignal: controller.signal,
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Rewrite it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(controller.signal.aborted).toBe(true);
    expect(caught).toBeInstanceOf(ModelRunUnfinishedError);
    expect(gradeFailure(readEvidence(caught), anySink).reason).not.toBe(
      "generation_cancelled",
    );
  });

  test("collects text through the error-aware streaming boundary", async () => {
    queueRun(textRun(["hello", " world"], "stop"));

    const output = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Say hello.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    });

    expect(output).toBe("hello world");
    // Collected text still comes off a streamed provider run: the engine
    // reaches the adapter through `chatStream`, never a blocking call.
    expect(onlyProviderRequest().method).toBe("chatStream");
  });

  test("propagates provider run errors from collected text", async () => {
    queueRun(
      runErrorRun({
        code: "invalid_request_error",
        message: "OpenAI rejected the request.",
      }),
    );

    const caught = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Say hello.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({
      code: PROVIDER_ERROR_CODE,
      message: PROVIDER_CALL_ERROR_MESSAGE,
      status: 502,
    });
  });

  test("classifies provider statuses after the run-error boundary", async () => {
    queueEveryAttempt(
      runErrorRun({ code: "429", message: "OpenAI rate limit exceeded." }),
    );

    const caught = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Say hello.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ code: PROVIDER_ERROR_CODE, status: 502 });
    expect(classifyAIError(caught)).toBe("quota_exhausted");
  });

  // An adapter whose SDK exception stringifies the response body into the
  // message reports the run error with no `code` and no `rawEvent`. The body is
  // then the only evidence of what the provider answered, so the wrap has to
  // keep it: without it quota, billing, retired model and outage all read as
  // one unnamed transport failure.
  test("classifies a run error whose only detail is the provider body", async () => {
    queueEveryAttempt(
      runErrorRun({
        message: JSON.stringify({
          error: {
            code: 429,
            message: "Resource has been exhausted.",
            status: "RESOURCE_EXHAUSTED",
          },
        }),
      }),
    );

    const caught = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Say hello.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    expect(classifyAIError(caught)).toBe("quota_exhausted");
  });

  test("leaves a plain-text run error unclassified", async () => {
    queueRun(runErrorRun({ message: "The model is currently overloaded." }));

    const caught = await generateTextForTestModel({
      caching: noCaching,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Say hello.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    expect(classifyAIError(caught)).toBe("unknown");
  });

  test("propagates provider run errors from streaming text", async () => {
    queueRun(
      runErrorRun({
        code: "rate_limit_exceeded",
        message: "OpenAI rate limit exceeded.",
      }),
    );

    const consume = async (): Promise<void> => {
      for await (const _delta of streamTextForTestModel({
        caching: noCaching,
        organizationId: null,
        userId: null,
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        dataClass: "customer",
        managedAIResidency: "eu",
        orgAIConfig: null,
        prompt: "Say hello.",
        task: "chat",
        serviceTier: "standard",
        tenantWorkspaceIds: [],
      })) {
        // Consume the full stream so terminal provider events are observed.
      }
    };
    const caught = await consume().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({
      code: PROVIDER_ERROR_CODE,
      message: PROVIDER_CALL_ERROR_MESSAGE,
      status: 502,
    });
  });
});

describe("prompt caching at the layer boundaries", () => {
  const caching = {
    enabled: true,
    scopeKey: "organization:contract-probe",
    ttl: "5m",
  } satisfies CachingDecision;
  const marker = { cache_control: { ttl: "5m", type: "ephemeral" } };
  const layered = {
    organization: "\n\nUser generally practices law in: Czechia.",
    static: "You are an AI inside stella.",
    turn: "\n\nUser registered as: First Member",
  } as const;
  const joined = `${layered.static}${layered.organization}${layered.turn}`;
  const modelOf = (
    provider: ResolvedTanStackTextModel["provider"],
    modelId: string,
  ) =>
    // The patch and the option merge read provider, modelId and modelOptions
    // only; the adapter is irrelevant here.
    asTestRaw<ResolvedTanStackTextModel>({
      adapter: {},
      keySource: "instance",
      modelId,
      modelOptions: {},
      provider,
    });
  const markerModels = [
    modelOf("anthropic", "claude-sonnet-4-6"),
    modelOf("openrouter", "anthropic/claude-sonnet-5.5"),
  ];
  const stringModels = [
    modelOf("openai", "gpt-5.5"),
    modelOf("openrouter", "openai/gpt-5.5"),
    modelOf("google", "gemini-3.5-flash"),
    modelOf("bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"),
    modelOf("mistral", "mistral-medium-latest"),
  ];

  test("organization instructions preserve enabled and disabled caching decisions", () => {
    const system = {
      ...layered,
      turn: `\n\n${buildOrganizationAIInstructionsPrompt("Use numbered paragraphs.")}${layered.turn}`,
    };
    for (const model of markerModels) {
      expect(systemPromptsPatch({ caching, model, system })).toEqual({
        systemPrompts: [
          { content: layered.static, metadata: marker },
          { content: layered.organization, metadata: marker },
          system.turn,
        ],
      });
      expect(systemPromptsPatch({ caching: noCaching, model, system })).toEqual(
        {
          systemPrompts: [
            `${system.static}${system.organization}${system.turn}`,
          ],
        },
      );
    }
  });

  test("marks the static and organization layers where the provider caches at markers", () => {
    for (const model of markerModels) {
      expect(systemPromptsPatch({ caching, model, system: layered })).toEqual({
        systemPrompts: [
          { content: layered.static, metadata: marker },
          { content: layered.organization, metadata: marker },
          layered.turn,
        ],
      });
      expect(
        systemPromptsPatch({
          caching,
          model,
          system: { ...layered, organization: "" },
        }),
      ).toEqual({
        systemPrompts: [
          { content: layered.static, metadata: marker },
          layered.turn,
        ],
      });
    }
  });

  test("sends every other provider, and any request without caching, the layers as one string", () => {
    for (const model of [...stringModels, ...markerModels]) {
      expect(
        systemPromptsPatch({
          caching: noCaching,
          model,
          system: layered,
        }),
      ).toEqual({ systemPrompts: [joined] });
    }
    for (const model of stringModels) {
      expect(systemPromptsPatch({ caching, model, system: layered })).toEqual({
        systemPrompts: [joined],
      });
    }
  });

  test("keeps a plain prompt's single end-of-prompt marker on Anthropic only", () => {
    const [anthropic, openRouterAnthropic] = markerModels;
    if (anthropic === undefined || openRouterAnthropic === undefined) {
      throw new TypeError("Both marker models are listed.");
    }
    expect(
      systemPromptsPatch({ caching, model: anthropic, system: joined }),
    ).toEqual({ systemPrompts: [{ content: joined, metadata: marker }] });
    expect(
      systemPromptsPatch({
        caching,
        model: openRouterAnthropic,
        system: joined,
      }),
    ).toEqual({ systemPrompts: [joined] });
  });

  test("adds the request-level marker only to a layered request on a marker-caching provider", () => {
    const optionsOf = (
      model: ResolvedTanStackTextModel,
      cacheConversation: boolean,
      decision: CachingDecision = caching,
    ) =>
      mergeGenerationOptions({
        cacheConversation,
        caching: decision,
        maxOutputTokens: 1000,
        model,
        serviceTier: "standard",
        temperature: undefined,
      });
    const [anthropic, openRouterAnthropic] = markerModels;
    if (anthropic === undefined || openRouterAnthropic === undefined) {
      throw new TypeError("Both marker models are listed.");
    }
    expect(optionsOf(anthropic, true)).toHaveProperty(
      "cache_control",
      marker.cache_control,
    );
    expect(optionsOf(openRouterAnthropic, true)).toHaveProperty(
      "cacheControl",
      marker.cache_control,
    );
    for (const model of markerModels) {
      expect(optionsOf(model, false)).toEqual(
        mergeGenerationOptions({
          caching,
          maxOutputTokens: 1000,
          model,
          serviceTier: "standard",
          temperature: undefined,
        }),
      );
      expect(optionsOf(model, true, noCaching)).not.toHaveProperty(
        "cache_control",
      );
      expect(optionsOf(model, true, noCaching)).not.toHaveProperty(
        "cacheControl",
      );
    }
    for (const model of stringModels) {
      expect(optionsOf(model, true)).toEqual(optionsOf(model, false));
    }
  });
});

describe("Anthropic extended-thinking budgets", () => {
  // Two modules decide the halves of one constraint: the task builder picks
  // `thinking.budget_tokens`, the merge picks `max_tokens`, and a budget that
  // reaches `max_tokens` describes a request Anthropic cannot serve. Walking
  // every offered model, task, and effort binds them, so a model added to the
  // budget form cannot drift back past the smallest allowance a caller asks
  // for.
  const SMALLEST_CALLER_ALLOWANCE = 1;

  test("keeps every emitted budget under the merged max_tokens", () => {
    for (const modelId of BYOK_MODEL_OPTIONS.anthropic) {
      for (const task of MODEL_TASKS) {
        for (const reasoningEffort of [undefined, ...REASONING_EFFORTS]) {
          const modelOptions = tanStackModelOptionsForTask({
            modelId,
            organizationId: null,
            provider: "anthropic",
            reasoningEffort,
            task,
          });
          const model = {
            adapter: providerAdapter,
            keySource: "byok",
            modelId,
            modelOptions,
            provider: "anthropic",
          } satisfies ResolvedTanStackTextModel;

          const merged: Record<string, unknown> = {
            ...mergeGenerationOptions({
              caching: noCaching,
              maxOutputTokens: SMALLEST_CALLER_ALLOWANCE,
              model,
              serviceTier: "standard",
              temperature: undefined,
            }),
          };

          let budget = 0;
          if (modelOptions.thinking?.type === "enabled") {
            const currentThinking: object = modelOptions.thinking;
            if (
              !("budget_tokens" in currentThinking) ||
              typeof currentThinking["budget_tokens"] !== "number"
            ) {
              throw new TypeError(
                "Expected enabled Anthropic thinking to carry a token budget",
              );
            }
            budget = currentThinking["budget_tokens"];
          }
          expect(merged["max_tokens"]).toBeGreaterThan(budget);
        }
      }
    }
  });

  test("keeps every offered model's whole chat request within its output limit", () => {
    for (const modelId of BYOK_MODEL_OPTIONS.anthropic) {
      for (const task of MODEL_TASKS) {
        for (const reasoningEffort of [undefined, ...REASONING_EFFORTS]) {
          const model = {
            adapter: providerAdapter,
            keySource: "byok",
            modelId,
            modelOptions: tanStackModelOptionsForTask({
              modelId,
              organizationId: null,
              provider: "anthropic",
              reasoningEffort,
              task,
            }),
            provider: "anthropic",
          } satisfies ResolvedTanStackTextModel;

          const merged: Record<string, unknown> = {
            ...mergeGenerationOptions({
              caching: noCaching,
              maxOutputTokens: chatTurnOutputTokens(model),
              model,
              serviceTier: "standard",
              temperature: undefined,
            }),
          };

          expect(merged["max_tokens"]).toBe(getOutputTokenLimit(modelId));
        }
      }
    }
    // No offered model reaches the clamp: every budget leaves room.
    expect(logs.at("WARN")).toEqual([]);
  });
});

const onlyProviderRequest = (): CapturedProviderRequest => {
  const captured = providerRequests.at(0);
  if (!captured || providerRequests.length !== 1) {
    throw new Error("Expected exactly one provider request.");
  }
  return captured;
};

const expectProviderJsonSchema = (schema: unknown): void => {
  if (!isRecord(schema)) {
    throw new TypeError("Expected the provider to receive a JSON Schema.");
  }
  expect(schema["type"]).toBe("object");
  expect(schema["properties"]).toHaveProperty("answer");
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

class ForeignTaggedError extends TaggedError("ForeignTaggedError")<{
  message: string;
}> {}

/** A chat run's reader failing on the run error the run yielded in-band. */
class InBandRunError extends TaggedError("InBandRunError")<{
  message: string;
  cause: unknown;
}> {}

describe("provider status recovery preserves failure ownership", () => {
  for (const error of [
    new HandlerError({
      status: 422,
      code: "validation_failed",
      message: "Invalid input",
    }),
    new ChatLoopDetectedError({ message: "Loop detected" }),
    new ChatEmptyCompletionError({ message: "Empty completion" }),
  ]) {
    test(`passes through ${error._tag} unchanged`, () => {
      expect(withRecoveredProviderStatus({ error, model: testModel })).toBe(
        error,
      );
    });
  }

  for (const { name, error } of [
    { name: "an Error", error: new Error("SENTINEL_LIBRARY_TEXT") },
    { name: "a TypeError", error: new TypeError("SENTINEL_LIBRARY_TEXT") },
    { name: "a thrown string", error: "SENTINEL_LIBRARY_TEXT" },
    { name: "a message object", error: { message: "SENTINEL_LIBRARY_TEXT" } },
    { name: "undefined", error: undefined },
    {
      name: "a foreign tagged error",
      error: new ForeignTaggedError({ message: "SENTINEL_LIBRARY_TEXT" }),
    },
    { name: "a panic", error: new Panic({ message: "SENTINEL_LIBRARY_TEXT" }) },
    {
      name: "an unhandled exception",
      error: new UnhandledException({
        cause: new Error("SENTINEL_LIBRARY_TEXT"),
      }),
    },
  ]) {
    test(`replaces ${name} with a fixed-message model run error`, () => {
      const recovered = withRecoveredProviderStatus({
        error,
        model: testModel,
      });
      expect(recovered).toBeInstanceOf(ModelRunError);
      expect(recovered).toMatchObject({
        message: MODEL_RUN_ERROR_MESSAGE,
        provider: testModel.provider,
        keySource: testModel.keySource,
      });
      expect(JSON.stringify(recovered)).not.toContain("SENTINEL");
      expect(String(asTestRaw<Error>(recovered).stack)).not.toContain(
        "SENTINEL",
      );
    });
  }

  test("keeps the caller's own abort", () => {
    const controller = new AbortController();
    controller.abort(new Error("caller abort"));
    const error: unknown = controller.signal.reason;
    expect(
      withRecoveredProviderStatus({
        error,
        model: testModel,
        abortSignal: controller.signal,
      }),
    ).toBe(error);
  });

  test("every foreign model-run failure leaves with an application-owned message and code", () => {
    const SENTINEL = "SENTINEL_ARBITRARY_PROVIDER_TEXT";
    const sentinelText = fc.string().map((text) => `${SENTINEL}${text}`);
    const foreignFailure = fc.oneof(
      sentinelText.map((message) => new Error(message)),
      sentinelText,
      fc
        .record({
          message: sentinelText,
          code: sentinelText,
          status: fc.integer({ min: 100, max: 599 }),
        })
        .map(({ message, code, status }) =>
          Object.assign(new Error(message), { code, status }),
        ),
      fc
        .record({ message: sentinelText, code: sentinelText })
        .map(
          ({ message, code }) =>
            new Error(JSON.stringify({ error: { message, code } })),
        ),
      fc
        .record({
          message: sentinelText,
          status: fc.integer({ min: 100, max: 599 }),
        })
        .map(
          ({ message, status }) =>
            new Error(message, {
              cause: Object.assign(new Error(message), { status }),
            }),
        ),
    );
    assertProperty(
      "every foreign model-run failure leaves with an application-owned message and code",
      fc.property(foreignFailure, (error) => {
        const recovered = withRecoveredProviderStatus({
          error,
          model: testModel,
        });
        expect(
          recovered instanceof ProviderCallError ||
            recovered instanceof ModelRunError,
        ).toBe(true);
        expect([
          PROVIDER_CALL_ERROR_MESSAGE,
          MODEL_RUN_ERROR_MESSAGE,
        ]).toContain(asTestRaw<Error>(recovered).message);
        expect([undefined, PROVIDER_ERROR_CODE]).toContain(
          asTestRaw<{ code?: string }>(recovered).code,
        );
        expect(JSON.stringify(recovered)).not.toContain(SENTINEL);
        expect(String(asTestRaw<Error>(recovered).stack)).not.toContain(
          SENTINEL,
        );
      }),
    );
  });

  test("projects a provider outage through wrapped causes without retaining its body", () => {
    const sentinel = "SENTINEL_PROVIDER_BODY";
    const error = new Error("Generation failed", {
      cause: Object.assign(new Error(sentinel), {
        status: 503,
        isRetryable: true,
      }),
    });
    const recovered = withRecoveredProviderStatus({ error, model: testModel });
    expect(recovered).toBeInstanceOf(ProviderCallError);
    expect(recovered).toMatchObject({
      providerStatus: 503,
      kind: "provider_unavailable",
      cause: { status: 503, isRetryable: true },
    });
    expect(JSON.stringify(recovered)).not.toContain(sentinel);
  });
});

test("recovers an unclassified provider failure wrapped without a status", () => {
  const provider = new ProviderCallError({
    model: testModel,
    status: 502,
    kind: "unknown",
  });
  const error = new Error("SENTINEL_WRAPPER", { cause: provider });
  const recovered = withRecoveredProviderStatus({ error, model: testModel });
  expect(recovered).toBeInstanceOf(ProviderCallError);
  expect(JSON.stringify(recovered)).not.toContain("SENTINEL_WRAPPER");
});

describe("model output that fails its schema", () => {
  const SENTINEL = "SENTINEL_MODEL_OUTPUT";
  const objectOptions = {
    admission: NO_ORGANIZATION_MODEL_DISPATCH,
    caching: noCaching,
    organizationId: null,
    userId: null,
    dataClass: "customer" as const,
    managedAIResidency: "eu" as const,
    orgAIConfig: null,
    outputSchema: v.strictObject({ answer: v.string() }),
    prompt: "Extract the answer.",
    task: "chat" as const,
    serviceTier: "standard" as const,
    tenantWorkspaceIds: [],
  };

  // A schema mismatch gets one repair turn, so it is queued twice; text that
  // is not JSON fails in the engine before any repair.
  for (const { name, runs } of [
    {
      name: "an object with an unexpected key",
      runs: [
        objectRun({ answer: "ok", [SENTINEL]: SENTINEL }),
        objectRun({ answer: "ok", [SENTINEL]: SENTINEL }),
      ],
    },
    {
      name: "a value of the wrong type",
      runs: [
        objectRun({ answer: [SENTINEL] }),
        objectRun({ answer: [SENTINEL] }),
      ],
    },
    {
      name: "text that is not JSON",
      runs: [objectRun(undefined, `${SENTINEL} is not JSON`)],
    },
  ]) {
    test(`reports ${name} without quoting it`, async () => {
      queuedRuns.push(...runs);

      const caught = await generateObjectForTestModel(objectOptions).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(caught).toBeInstanceOf(ModelRunError);
      expect(JSON.stringify(caught)).not.toContain(SENTINEL);
      expect(String(asTestRaw<Error>(caught).stack)).not.toContain(SENTINEL);
    });
  }
});

describe("a structured answer its schema rejects gets one repair turn", () => {
  const objectOptions = {
    admission: NO_ORGANIZATION_MODEL_DISPATCH,
    caching: noCaching,
    organizationId: null,
    userId: null,
    dataClass: "customer" as const,
    managedAIResidency: "eu" as const,
    orgAIConfig: null,
    outputSchema: v.strictObject({ answer: v.string(), page: v.number() }),
    prompt: "Extract the answer.",
    task: "chat" as const,
    serviceTier: "standard" as const,
    tenantWorkspaceIds: [],
  };

  const outcomeLogs = () =>
    logs.records
      .filter(({ message }) => message === "ai.structured_output.outcome")
      .map(({ attributes }) => ({
        result: attributes?.["ai.structured_output.result"],
        rung: attributes?.["ai.structured_output.rung"],
        issueTypes: attributes?.["ai.structured_output.issue_types"],
      }));

  const lastUserContent = (request: CapturedProviderRequest | undefined) => {
    const messages = request?.messages;
    const last: unknown = Array.isArray(messages) ? messages.at(-1) : undefined;
    return JSON.stringify(last);
  };

  test("a first answer that matches is returned without a repair turn", async () => {
    queueRun(objectRun({ answer: "ok", page: 3 }));

    const object = await generateObjectForTestModel(objectOptions);

    expect(object).toEqual({ answer: "ok", page: 3 });
    expect(providerRequests).toHaveLength(1);
    expect(outcomeLogs()).toEqual([]);
  });

  test("the same model is shown where its answer breaks the schema and its fix is returned", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: 3 }));

    const object = await generateObjectForTestModel(objectOptions);

    expect(object).toEqual({ answer: "ok", page: 3 });
    expect(providerRequests).toHaveLength(2);
    const repairRequest = providerRequests[1];
    expect(lastUserContent(repairRequest)).toContain("page: expected number");
    // The repair turn names the path and the expectation, never the value.
    expect(lastUserContent(repairRequest)).not.toContain("three");
    expect(outcomeLogs()).toEqual([
      { result: "ok", rung: "model_repair", issueTypes: "number" },
    ]);
  });

  test("the caller's dispatch check runs before every request, the repair turn included", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: 3 }));
    const sentBeforeCheck: number[] = [];

    const object = await generateObjectForTestModel({
      ...objectOptions,
      beforeEachDispatch: async () => {
        sentBeforeCheck.push(providerRequests.length);
        return await Promise.resolve(Result.ok(undefined));
      },
    });

    expect(object).toEqual({ answer: "ok", page: 3 });
    expect(sentBeforeCheck).toEqual([0, 1]);
  });

  test("a dispatch check that refuses before the repair turn sends no repair", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: 3 }));
    let checks = 0;

    const refusal = new Error("Consent withdrawn");
    const caught = await generateObjectForTestModel({
      ...objectOptions,
      beforeEachDispatch: async () => {
        checks += 1;
        return await Promise.resolve(
          checks > 1 ? Result.err(refusal) : Result.ok(undefined),
        );
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    // The caller's own refusal, untouched, and no repair outcome recorded.
    expect(caught).toBeInstanceOf(DispatchRefusedError);
    expect(caught).toMatchObject({ refusal });
    expect(checks).toBe(2);
    expect(providerRequests).toHaveLength(1);
    expect(outcomeLogs()).toEqual([]);
  });

  test("a repair that still breaks the schema fails as invalid output after one turn", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: "3" }));

    const caught = await generateObjectForTestModel(objectOptions).then(
      () => undefined,
      (error: unknown) => error,
    );

    // "3" is not converted to 3: the answer passes the schema or fails.
    expect(caught).toBeInstanceOf(ModelOutputInvalidError);
    expect(classifyAIError(caught)).toBe("output_invalid");
    expect(providerRequests).toHaveLength(2);
    expect(outcomeLogs()).toEqual([
      { result: "failed", rung: "fallback_model", issueTypes: "number" },
    ]);
    // The outcome line carries paths and types, never the model's values.
    expect(JSON.stringify(logs.records)).not.toContain("three");
  });

  test("a missing field is not filled in on the model's behalf", async () => {
    queueRun(objectRun({ answer: "ok" }));
    queueRun(objectRun({ answer: "ok" }));

    const caught = await generateObjectForTestModel(objectOptions).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(ModelOutputInvalidError);
    expect(lastUserContent(providerRequests[1])).toContain("page: expected");
  });

  test("a cancelled repair turn is a cancellation, not invalid output", async () => {
    const controller = new AbortController();
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(cancelledObjectRun({ answer: "ok", page: 3 }, controller));

    const caught = await generateObjectForTestModel({
      ...objectOptions,
      abortSignal: controller.signal,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({ status: 502 });
    expect(
      gradeFailure(
        readEvidence(caught),
        failureSink({ event: "generation.test", expected: [] }),
      ),
    ).toMatchObject({ reason: "generation_cancelled" });
    // The tried repair is still counted.
    expect(outcomeLogs()).toEqual([
      { result: "failed", rung: "repair_failed", issueTypes: "number" },
    ]);
  });
});

describe("a chat run a caller consumes itself", () => {
  const SENTINEL = "SENTINEL_RUN_ERROR_TEXT";

  const consume = async () => {
    const chunks: unknown[] = [];
    const caught = await (async () => {
      for await (const chunk of streamTanStackChatRun({
        threadId: "test-thread",
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        userId: null,
        model: testModel,
        adapter: testModel.adapter,
        messages: [{ role: "user", content: "Hello" }],
      })) {
        chunks.push(chunk);
      }
    })().then(
      () => undefined,
      (error: unknown) => error,
    );
    return { chunks, caught };
  };

  test("hands out a run error with the fixed message and the classified kind", async () => {
    queueEveryAttempt(
      runErrorRun({
        code: `${SENTINEL}_code`,
        message: JSON.stringify({
          error: { code: 429, message: SENTINEL },
        }),
      }),
    );

    const { chunks, caught } = await consume();

    expect(caught).toBeUndefined();
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: EventType.RUN_ERROR,
        message: PROVIDER_CALL_ERROR_MESSAGE,
        code: "quota_exhausted",
      }),
    );
    expect(JSON.stringify(chunks)).not.toContain(SENTINEL);
  });

  test("hands out a thrown provider failure without its text", async () => {
    queueRun(throwingRun(new Error(SENTINEL)));

    const { chunks, caught } = await consume();

    // The engine reports an adapter exception as a run error chunk or
    // rethrows it; either way no provider text leaves the wrapper.
    expect([undefined, "ProviderCallError", "ModelRunError"]).toContain(
      asTestRaw<Error | undefined>(caught)?.name,
    );
    expect(JSON.stringify({ chunks, caught })).not.toContain(SENTINEL);
  });
});

describe("an unrepaired structured answer falls back once within the approved set", () => {
  const primaryModelId = BYOK_MODEL_OPTIONS.openai[0];
  const orgAIConfig = {
    providers: [{ provider: "openai", apiKey: "fixture-key" }],
    overrideModels: null,
    decision: null,
  } satisfies OrgAIConfig;
  const options = {
    admission: NO_ORGANIZATION_MODEL_DISPATCH,
    organizationId: null,
    userId: null,
    orgAIConfig,
    caching: noCaching,
    dataClass: "customer",
    managedAIResidency: "us",
    outputSchema: v.strictObject({ answer: v.string(), page: v.number() }),
    prompt: "Extract the answer.",
    task: "chat",
    serviceTier: "standard",
    tenantWorkspaceIds: [],
  } as const;

  type ResolveOptions = Parameters<
    NonNullable<
      Parameters<typeof generateTanStackObjectForTask>[0]["resolveTextModel"]
    >
  >[0];
  const resolver = (request: ResolveOptions) => ({
    ...testModel,
    modelId: request.modelId?.split("::").slice(1).join("::") ?? primaryModelId,
  });
  const fallbackOutcome = () =>
    logs.records.findLast(
      ({ message }) => message === "ai.structured_output.outcome",
    )?.attributes;

  test("a second approved model gets only the original request and must match the full schema", async () => {
    queueRun(objectRun({ answer: "SENTINEL_PRIMARY", page: "three" }));
    queueRun(objectRun({ answer: "SENTINEL_REPAIR", page: "3" }));
    queueRun(objectRun({ answer: "ok", page: 3 }));
    const resolutions: ResolveOptions[] = [];
    const result = await generateTanStackObjectForTask({
      ...options,
      resolveTextModel: (request) => {
        resolutions.push(request);
        return resolver(request);
      },
    });
    expect(result).toEqual({ answer: "ok", page: 3 });
    expect(resolutions).toHaveLength(2);
    const fallback = resolutions[1];
    expect(fallback?.modelId).toStartWith("openai::");
    expect(fallback?.modelId).not.toBe(`openai::${primaryModelId}`);
    expect(fallback?.admission).toBe(options.admission);
    expect(fallback).toMatchObject({
      dataClass: "customer",
      managedAIResidency: "us",
    });
    expect(providerRequests).toHaveLength(3);
    expect(providerRequests[2]?.messages).toEqual(
      providerRequests[0]?.messages,
    );
    expect(JSON.stringify(providerRequests[2])).not.toContain("SENTINEL_");
    expect(fallbackOutcome()).toMatchObject({
      "ai.structured_output.rung": "fallback_model",
      "ai.structured_output.result": "ok",
      "ai.structured_output.fallback_model_id": fallback?.modelId,
    });
    expect(JSON.stringify(logs.records)).not.toContain("SENTINEL_");
  });

  test("fallback stays on the assigned provider and reuses live organization admission", async () => {
    queueRun(objectRun({ answer: "SENTINEL_PRIMARY", page: "three" }));
    queueRun(objectRun({ answer: "SENTINEL_REPAIR", page: "3" }));
    queueRun(objectRun({ answer: "ok", page: 3 }));
    const organizationId = toSafeId<"organization">("org_structured_fallback");
    const resolutions: ResolveOptions[] = [];
    const result = await admitModelDispatch({
      organizationId,
      userId: null,
      actionKind: "templates.fill",
      organizationStateDb: testOrganizationStateDb,
      signal: new AbortController().signal,
      run: async (admission) =>
        await generateTanStackObjectForTask({
          ...options,
          organizationId,
          admission,
          orgAIConfig: {
            ...orgAIConfig,
            providers: [
              ...orgAIConfig.providers,
              { provider: "google", apiKey: "fixture-google-key" },
            ],
          },
          resolveTextModel: (request) => {
            resolutions.push(request);
            expect(request.admission).toBe(admission);
            expect(admission.signal.aborted).toBe(false);
            return resolver(request);
          },
        }),
    });
    expect(result.unwrap()).toEqual({ answer: "ok", page: 3 });
    expect(resolutions).toHaveLength(2);
    expect(resolutions[1]?.modelId).toStartWith("openai::");
    expect(providerRequests[2]?.messages).toEqual(
      providerRequests[0]?.messages,
    );
    expect(JSON.stringify(providerRequests[2])).not.toContain("SENTINEL_");
  });

  test("a pinned resolver cannot resend the request as a different model", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: "3" }));
    queueRun(objectRun({ answer: "ok", page: "4" }));
    const caught = await rejectionOf(
      generateTanStackObjectForTask({
        ...options,
        resolveTextModel: () => resolver(options),
      }),
    );
    expect(caught).toBeInstanceOf(ModelOutputInvalidError);
    expect(providerRequests).toHaveLength(2);
  });

  test("a throttled fallback retries its own request without restarting the ladder", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: "3" }));
    queueRun({
      type: "throw",
      error: Object.assign(
        new Error("Rate limit exceeded. Please retry in 1ms."),
        {
          status: 429,
          headers: new Headers({ "retry-after-ms": "1" }),
        },
      ),
    });
    queueRun(objectRun({ answer: "ok", page: 3 }));
    const resolutions: ResolveOptions[] = [];
    expect(
      await generateTanStackObjectForTask({
        ...options,
        resolveTextModel: (request) => {
          resolutions.push(request);
          return resolver(request);
        },
      }),
    ).toEqual({ answer: "ok", page: 3 });
    expect(resolutions).toHaveLength(2);
    expect(providerRequests).toHaveLength(4);
    expect(providerRequests[3]?.messages).toEqual(
      providerRequests[2]?.messages,
    );
    expect(providerRequests[3]?.messages).toEqual(
      providerRequests[0]?.messages,
    );
  });

  test("a dispatch check runs before the fallback model's request, and its refusal sends nothing and records no fallback", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: "3" }));
    queueRun(objectRun({ answer: "ok", page: 3 }));
    const gate = refusingAfter(2);

    const caught = await rejectionOf(
      generateTanStackObjectForTask({
        ...options,
        resolveTextModel: resolver,
        beforeEachDispatch: gate.check,
      }),
    );

    expect(caught).toBeInstanceOf(DispatchRefusedError);
    expect(caught).toMatchObject({ refusal: gate.refusal });
    expect(gate.sentAtCheck).toEqual([0, 1, 2]);
    expect(providerRequests).toHaveLength(2);
    expect(fallbackOutcome()).toBeUndefined();
  });

  test("a dispatch check runs before a retry after the provider's delay, and its refusal sends nothing", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: "3" }));
    queueRun({
      type: "throw",
      error: Object.assign(
        new Error("Rate limit exceeded. Please retry in 1ms."),
        {
          status: 429,
          headers: new Headers({ "retry-after-ms": "1" }),
        },
      ),
    });
    queueRun(objectRun({ answer: "ok", page: 3 }));
    const gate = refusingAfter(3);

    const caught = await rejectionOf(
      generateTanStackObjectForTask({
        ...options,
        resolveTextModel: resolver,
        beforeEachDispatch: gate.check,
      }),
    );

    expect(caught).toBeInstanceOf(DispatchRefusedError);
    expect(gate.sentAtCheck).toEqual([0, 1, 2, 3]);
    expect(providerRequests).toHaveLength(3);
    expect(fallbackOutcome()).toBeUndefined();
  });

  test("a repair rejected as invalid structured output still reaches the approved fallback", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(
      throwingRun(
        Object.assign(new Error("SENTINEL_INVALID_REPAIR"), {
          code: "structured-output-validation-failed",
        }),
      ),
    );
    queueRun(objectRun({ answer: "ok", page: 3 }));
    expect(
      await generateTanStackObjectForTask({
        ...options,
        resolveTextModel: resolver,
      }),
    ).toEqual({ answer: "ok", page: 3 });
    expect(providerRequests).toHaveLength(3);
    expect(providerRequests[2]?.messages).toEqual(
      providerRequests[0]?.messages,
    );
    expect(JSON.stringify(providerRequests[2])).not.toContain("SENTINEL_");
    expect(fallbackOutcome()).toMatchObject({
      "ai.structured_output.rung": "fallback_model",
    });
  });

  test("the fallback is never repaired or coerced", async () => {
    for (const page of ["three", "3", "4"]) {
      queueRun(objectRun({ answer: "ok", page }));
    }
    const caught = await rejectionOf(
      generateTanStackObjectForTask({
        ...options,
        resolveTextModel: resolver,
      }),
    );
    expect(caught).toBeInstanceOf(ModelOutputInvalidError);
    expect(providerRequests).toHaveLength(3);
    expect(fallbackOutcome()).toMatchObject({
      "ai.structured_output.rung": "fallback_model",
      "ai.structured_output.result": "failed",
    });
  });

  test("an organization with no other role model records a skipped fallback", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: "3" }));
    const caught = await rejectionOf(
      generateTanStackObjectForTask({
        ...options,
        orgAIConfig: { providers: [], overrideModels: null, decision: null },
        resolveTextModel: () => resolver(options),
      }),
    );
    expect(caught).toBeInstanceOf(ModelOutputInvalidError);
    expect(providerRequests).toHaveLength(2);
    expect(fallbackOutcome()).toMatchObject({
      "ai.structured_output.rung": "fallback_skipped",
      "ai.structured_output.result": "failed",
    });
  });

  test("fallback resolution shares the original deadline and abort signal", async () => {
    queueRun(objectRun({ answer: "ok", page: "three" }));
    queueRun(objectRun({ answer: "ok", page: "3" }));
    const pending = Promise.withResolvers<ResolvedTanStackTextModel>();
    const signals: (AbortSignal | undefined)[] = [];
    const caught = await rejectionOf(
      generateTanStackObjectForTask({
        ...options,
        deadlineMs: 40,
        resolveTextModel: async (request) => {
          signals.push(request.abortSignal);
          return request.modelId === undefined
            ? resolver(options)
            : await pending.promise;
        },
      }),
    );
    expect(caught).toBeInstanceOf(ModelDeadlineExceededError);
    expect(signals).toHaveLength(2);
    expect(signals[1]).toBe(signals[0]);
    expect(signals[1]?.aborted).toBe(true);
    expect(providerRequests).toHaveLength(2);
  });
});

// A provider that streams its structured answer natively, as Gemini's adapter
// does: the engine reads the adapter's own run error codes from this path,
// which is where a cut-off answer is noticed in production.
type StructuredStream = (
  signal: AbortSignal | undefined,
) => AsyncIterable<StreamChunk>;

const structuredStreamModel = (
  stream: StructuredStream,
): ResolvedTanStackTextModel => {
  const adapter: AnyTextAdapter = {
    ...providerAdapter,
    structuredOutputStream: (options) =>
      stream(options.chatOptions.request?.signal ?? undefined),
  };
  return { ...testModel, adapter };
};

const runStarted = {
  type: EventType.RUN_STARTED,
  runId: PROVIDER_RUN_ID,
  threadId: PROVIDER_THREAD_ID,
} satisfies StreamChunk;

const partialAnswer = (delta: string): StreamChunk[] => [
  {
    type: EventType.TEXT_MESSAGE_START,
    messageId: PROVIDER_MESSAGE_ID,
    role: "assistant",
  },
  {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: PROVIDER_MESSAGE_ID,
    delta,
  },
];

const structuredRunError = (code: string, message: string): StreamChunk => ({
  type: EventType.RUN_ERROR,
  runId: PROVIDER_RUN_ID,
  threadId: PROVIDER_THREAD_ID,
  code,
  message,
});

const untilAborted = async (signal: AbortSignal | undefined): Promise<void> => {
  if (signal === undefined) {
    throw new Error("The engine must hand the adapter the run's signal");
  }
  if (signal.aborted) {
    return;
  }
  const aborted = Promise.withResolvers<undefined>();
  signal.addEventListener(
    "abort",
    () => {
      aborted.resolve(undefined);
    },
    { once: true },
  );
  await aborted.promise;
};

const OBJECT_OPTIONS = {
  admission: NO_ORGANIZATION_MODEL_DISPATCH,
  caching: noCaching,
  organizationId: null,
  userId: null,
  dataClass: "customer",
  managedAIResidency: "eu",
  orgAIConfig: null,
  outputSchema: v.strictObject({ answer: v.string() }),
  prompt: "Extract the answer.",
  task: "chat",
  serviceTier: "standard",
  tenantWorkspaceIds: [],
} as const;

const generateObjectWith = async (
  stream: StructuredStream,
  extra: { abortSignal?: AbortSignal; deadlineMs?: number } = {},
): Promise<unknown> =>
  await generateTanStackObjectForTask({
    ...OBJECT_OPTIONS,
    ...extra,
    resolveTextModel: () => structuredStreamModel(stream),
  }).then(
    () => undefined,
    (error: unknown) => error,
  );

describe("a structured answer that arrived but cannot be used is named", () => {
  const PARTIAL_ANSWER = "partial";

  test("an answer the provider stopped at its output ceiling is incomplete", async () => {
    const caught = await generateObjectWith(async function* () {
      yield runStarted;
      yield* partialAnswer(`{"answer": "${PARTIAL_ANSWER}`);
      yield structuredRunError(
        "max_tokens",
        "The response was cut off because the maximum token limit was reached.",
      );
    });

    expect(caught).toBeInstanceOf(ModelOutputIncompleteError);
    expect(classifyAIError(caught)).toBe("output_incomplete");
    expect(gradeFailure(readEvidence(caught), anySink)).toMatchObject({
      reason: "model_output_incomplete",
      grade: "transient",
    });
  });

  test("OpenAI's spelling of the output-ceiling stop is incomplete too", async () => {
    const caught = await generateObjectWith(async function* () {
      yield runStarted;
      yield* partialAnswer(`{"answer": "${PARTIAL_ANSWER}`);
      yield structuredRunError("incomplete", "max_output_tokens");
    });

    expect(caught).toBeInstanceOf(ModelOutputIncompleteError);
  });

  test("a cut-off answer that does not parse is incomplete, not unclassified", async () => {
    const caught = await generateObjectWith(async function* () {
      yield runStarted;
      yield* partialAnswer(`{"answer": "${PARTIAL_ANSWER}`);
      yield structuredRunError(
        "parse-error",
        `Failed to parse JSON content: {"answer": "${PARTIAL_ANSWER}`,
      );
    });

    expect(caught).toBeInstanceOf(ModelOutputIncompleteError);
    expect(gradeFailure(readEvidence(caught), anySink).reason).toBe(
      "model_output_incomplete",
    );
  });

  test("a complete answer its schema rejects is invalid", async () => {
    const caught = await generateObjectWith(async function* () {
      yield runStarted;
      const raw = JSON.stringify({ answer: [PARTIAL_ANSWER] });
      yield* partialAnswer(raw);
      yield {
        type: EventType.CUSTOM,
        name: "structured-output.complete",
        value: { object: { answer: [PARTIAL_ANSWER] }, raw },
      } satisfies StreamChunk;
      yield {
        type: EventType.RUN_FINISHED,
        runId: PROVIDER_RUN_ID,
        threadId: PROVIDER_THREAD_ID,
        finishReason: "stop",
      } satisfies StreamChunk;
    });

    expect(caught).toBeInstanceOf(ModelOutputInvalidError);
    expect(classifyAIError(caught)).toBe("output_invalid");
    expect(gradeFailure(readEvidence(caught), anySink).reason).toBe(
      "model_output_invalid",
    );
  });

  // The codes are a closed vocabulary: a code the engine or adapter does not
  // use for an unusable answer must not be read as one.
  test("an unrelated run error code stays the generic model run error", async () => {
    const caught = await generateObjectWith(async function* () {
      yield runStarted;
      yield structuredRunError("something-else", "Unrelated failure.");
    });

    expect(caught).toBeInstanceOf(ModelRunError);
    expect(caught).not.toBeInstanceOf(ModelOutputIncompleteError);
    expect(caught).not.toBeInstanceOf(ModelOutputInvalidError);
  });
});

describe("a generation bounded by its own deadline", () => {
  test("a structured run that outlives its deadline fails as timed out", async () => {
    const caught = await generateObjectWith(
      async function* (signal) {
        yield runStarted;
        await untilAborted(signal);
      },
      { deadlineMs: 40 },
    );

    expect(caught).toBeInstanceOf(ModelDeadlineExceededError);
    expect(caught).toMatchObject({ deadlineMs: 40, status: 502 });
    expect(classifyAIError(caught)).toBe("deadline_exceeded");
    expect(gradeFailure(readEvidence(caught), anySink)).toMatchObject({
      reason: "model_deadline_exceeded",
      grade: "transient",
    });
  });

  // The deadline bounds model resolution as well as the provider call: a
  // resolver that never settles must not hold the run past it.
  test("a run whose model resolution never settles fails as timed out", async () => {
    const pending = Promise.withResolvers<ResolvedTanStackTextModel>();
    const resolveModel = async () => await pending.promise;
    const object = await generateTanStackObjectForTask({
      ...OBJECT_OPTIONS,
      deadlineMs: 40,
      resolveTextModel: resolveModel,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    const text = await generateTanStackTextForTask({
      caching: noCaching,
      deadlineMs: 40,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Rewrite it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
      resolveTextModel: resolveModel,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    for (const caught of [object, text]) {
      expect(caught).toBeInstanceOf(ModelDeadlineExceededError);
      expect(caught).toMatchObject({ deadlineMs: 40, status: 502 });
      expect(classifyAIError(caught)).toBe("deadline_exceeded");
      expect(gradeFailure(readEvidence(caught), anySink).reason).toBe(
        "model_deadline_exceeded",
      );
    }
    expect(providerRequests).toHaveLength(0);
  });

  test("a caller's own abort under a deadline that has not fired is a cancellation", async () => {
    const controller = new AbortController();
    const caught = await generateObjectWith(
      async function* (signal) {
        yield runStarted;
        controller.abort();
        await untilAborted(signal);
      },
      { abortSignal: controller.signal, deadlineMs: 60_000 },
    );

    expect(caught).not.toBeInstanceOf(ModelDeadlineExceededError);
    expect(gradeFailure(readEvidence(caught), anySink).reason).toBe(
      "generation_cancelled",
    );
  });

  test("a run that answers within its deadline returns the answer", async () => {
    const answer = { answer: "on time" };
    const raw = JSON.stringify(answer);
    expect(
      await generateTanStackObjectForTask({
        ...OBJECT_OPTIONS,
        deadlineMs: 60_000,
        resolveTextModel: () =>
          structuredStreamModel(async function* () {
            yield runStarted;
            yield* partialAnswer(raw);
            yield {
              type: EventType.CUSTOM,
              name: "structured-output.complete",
              value: { object: answer, raw },
            } satisfies StreamChunk;
            yield {
              type: EventType.RUN_FINISHED,
              runId: PROVIDER_RUN_ID,
              threadId: PROVIDER_THREAD_ID,
              finishReason: "stop",
            } satisfies StreamChunk;
          }),
      }),
    ).toEqual(answer);
  });

  test("a text run that outlives its deadline fails as timed out", async () => {
    const adapter: AnyTextAdapter = {
      ...providerAdapter,
      async *chatStream(options) {
        yield runStarted;
        await untilAborted(options.request?.signal ?? undefined);
      },
    };
    const caught = await generateTanStackTextForTask({
      caching: noCaching,
      deadlineMs: 40,
      finishPolicy: "require-complete",
      organizationId: null,
      userId: null,
      admission: NO_ORGANIZATION_MODEL_DISPATCH,
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      prompt: "Rewrite it.",
      task: "chat",
      serviceTier: "standard",
      tenantWorkspaceIds: [],
      resolveTextModel: () => ({ ...testModel, adapter }),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(ModelDeadlineExceededError);
    expect(classifyAIError(caught)).toBe("deadline_exceeded");
  });
});

describe("an output token budget bounded by the model's catalog limit", () => {
  // SAFETY: the helpers read only provider/modelOptions/modelId.
  const modelFor = (
    provider: (typeof TANSTACK_AI_PROVIDERS)[number],
    modelId: string,
  ): ResolvedTanStackTextModel =>
    /* oxlint-disable typescript/no-unsafe-type-assertion -- focused pure helper test */
    ({
      adapter: {},
      keySource: "byok",
      modelId,
      modelOptions: {},
      provider,
    }) as ResolvedTanStackTextModel;
  /* oxlint-enable typescript/no-unsafe-type-assertion */

  test("every offered model answers a budget within its own limit", () => {
    for (const provider of TANSTACK_AI_PROVIDERS) {
      for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
        const limit = getOutputTokenLimit(modelId);
        // The catalog guard: an offered model the catalog gives no limit
        // would leave the budget to the provider's own default.
        expect(limit).toBeGreaterThan(0);
        const model = modelFor(provider, modelId);
        for (const budget of [1, 16_384, 10_000_000]) {
          expect(outputTokensWithinModelLimit(model, budget)).toBe(
            Math.min(budget, limit ?? 0),
          );
        }
      }
    }
  });

  test("the budget reaches the request as the provider's output option", async () => {
    queueRun(objectRun({ answer: "ok" }));
    const model = modelFor("openai", "gpt-5.5");
    expect(getOutputTokenLimit("gpt-5.5")).toBeGreaterThan(16_384);

    await generateTanStackObjectForTask({
      ...OBJECT_OPTIONS,
      outputTokenBudget: 16_384,
      resolveTextModel: () => ({ ...model, adapter: providerAdapter }),
    });

    expect(providerRequests.at(-1)?.modelOptions).toMatchObject({
      max_output_tokens: 16_384,
    });
  });

  test("a model the catalog does not list keeps the provider's default", async () => {
    queueRun(objectRun({ answer: "ok" }));

    await generateObjectForTestModel({
      ...OBJECT_OPTIONS,
      outputTokenBudget: 16_384,
    });

    expect(providerRequests.at(-1)?.modelOptions).not.toHaveProperty(
      "max_output_tokens",
    );
  });

  test("a budget that is not a positive integer is refused", () => {
    const model = modelFor("openai", "gpt-5.5");
    for (const budget of [0, -1, 1.5, Number.NaN]) {
      expect(() => outputTokensWithinModelLimit(model, budget)).toThrow(
        "An output token budget must be a positive integer",
      );
    }
  });
});

describe("a model request's failure is recorded once, after its last send", () => {
  // A transient answer the retry policy sends again after the stated 1 ms.
  const SERVICE_UNAVAILABLE_BODY = JSON.stringify({
    error: {
      code: 503,
      message: "Service unavailable. Please retry in 1ms.",
    },
  });
  // What a failed send reports it consumed before failing.
  const FAILED_SEND_USAGE = {
    promptTokens: 7,
    completionTokens: 1,
    totalTokens: 8,
  } satisfies TokenUsage;
  const unavailableRunError = (): ProviderRun =>
    runErrorRun({
      message: SERVICE_UNAVAILABLE_BODY,
      usage: FAILED_SEND_USAGE,
    });
  const unavailableThrow = (): ProviderRun =>
    throwingRun(
      Object.assign(new Error("Service unavailable"), {
        status: 503,
        headers: new Headers({ "retry-after-ms": "1" }),
      }),
    );

  // A completed request is recorded from the usage its answer reports.
  const ANSWER_USAGE = {
    promptTokens: 12,
    completionTokens: 3,
    totalTokens: 15,
  } satisfies TokenUsage;

  // Every send's reported usage is metered: the ledger rows the request's
  // calls inserted, in order.
  let meteredRows: unknown[] = [];
  // Metering resolves when `meteringSettled` does: the engine holds a run
  // open until its deferred metering settles.
  const requestAnalytics = (
    meteringSettled: Promise<void> = Promise.resolve(),
    clock?: TestClock,
  ) => {
    const { safeDb } = createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                currentPeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
                currentPeriodStart: new Date("2026-06-01T00:00:00.000Z"),
                status: "active",
              },
            ],
            for: async () => [{ id: METERED_WORKSPACE_ID }],
          }),
        }),
      }),
      insert: () => ({
        values: (values: unknown) => {
          meteredRows.push(values);
          return {
            onConflictDoNothing: () => ({
              returning: async () => {
                await meteringSettled;
                return [{ id: `usage_event_${meteredRows.length}` }];
              },
            }),
          };
        },
      }),
    });
    return createTanStackAIAnalyticsCallbacks({
      clock,
      dataClass: "customer",
      feature: "test.request-attempts",
      modelTier: MANAGED_MODEL_TIER.standard,
      orgAIConfig: null,
      traceId: "trace-request-attempts",
      usageMetering: {
        actionType: "chat",
        organizationId: toSafeId<"organization">("org_request_attempts"),
        safeDb,
        serviceTier: "standard",
        userId: toSafeId<"user">("user_request_attempts"),
        workspaceId: METERED_WORKSPACE_ID,
      },
    });
  };
  const METERED_WORKSPACE_ID = toSafeId<"workspace">(
    "workspace_request_attempts",
  );

  beforeEach(() => {
    meteredRows = [];
  });

  type RequestOutcome =
    { type: "answered" } | { type: "failed"; error: unknown };

  const settle = async (
    request: () => Promise<unknown>,
  ): Promise<RequestOutcome> =>
    await request().then(
      (): RequestOutcome => ({ type: "answered" }),
      (error: unknown): RequestOutcome => ({ type: "failed", error }),
    );

  const expectProviderUnavailable = (failure: unknown) => {
    expect(classifyAIError(failure)).toBe("provider_unavailable");
  };

  const failureOf = (outcome: RequestOutcome): unknown => {
    switch (outcome.type) {
      case "failed":
        return outcome.error;
      case "answered":
        return panic("Expected the request to fail");
      default:
        outcome satisfies never;
        return panic("Unhandled request outcome");
    }
  };

  // Each send's own generation record: whether it failed, and the input
  // tokens it reported.
  const callRecords = () =>
    analytics.events.flatMap((captured) =>
      captured.event === SERVER_ANALYTICS_EVENTS.aiGeneration
        ? [
            {
              failed: captured.properties["$ai_is_error"] === true,
              inputTokens: captured.properties["$ai_input_tokens"],
            },
          ]
        : [],
    );

  // Each path sends through a different retry seam: the streamed text
  // (in-band run error, retried by the stream loop), the awaited object
  // (thrown failure, retried by the awaited loop) and a chat run its caller
  // reads (in-band run error, whose failure hook runs only after the retry
  // loop has let go of the stream).
  const PATHS = {
    text: {
      failure: unavailableRunError,
      failureUsage: FAILED_SEND_USAGE,
      expectFailure: expectProviderUnavailable,
      answer: (): ProviderRun => ({
        type: "text",
        deltas: ["Hello"],
        finish: "stop",
        usage: ANSWER_USAGE,
      }),
      send: async () =>
        await generateTextForTestModel({
          analytics: requestAnalytics(),
          caching: noCaching,
          finishPolicy: "require-complete",
          organizationId: null,
          userId: null,
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          dataClass: "customer",
          managedAIResidency: "eu",
          orgAIConfig: null,
          prompt: "Say hello.",
          task: "chat",
          serviceTier: "standard",
          tenantWorkspaceIds: [],
        }),
    },
    object: {
      failure: unavailableThrow,
      // A thrown failure carries no usage.
      failureUsage: undefined,
      expectFailure: expectProviderUnavailable,
      answer: (): ProviderRun => ({
        type: "object",
        object: { answer: "ok" },
        raw: '{"answer":"ok"}',
        usage: ANSWER_USAGE,
      }),
      send: async () =>
        await generateObjectForTestModel({
          analytics: requestAnalytics(),
          caching: noCaching,
          organizationId: null,
          userId: null,
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          dataClass: "customer",
          managedAIResidency: "eu",
          orgAIConfig: null,
          outputSchema: v.strictObject({ answer: v.string() }),
          prompt: "Extract the answer.",
          task: "chat",
          serviceTier: "standard",
          tenantWorkspaceIds: [],
        }),
    },
    "chat run": {
      failure: unavailableRunError,
      failureUsage: FAILED_SEND_USAGE,
      // A chat run hands its reader the failure in-band.
      expectFailure: (failure: unknown) => {
        expect(failure).toBeInstanceOf(InBandRunError);
        expect(failure).toHaveProperty(
          "cause",
          expect.objectContaining({
            type: EventType.RUN_ERROR,
            code: "provider_unavailable",
            usage: FAILED_SEND_USAGE,
          }),
        );
      },
      answer: (): ProviderRun => ({
        type: "text",
        deltas: ["Hello"],
        finish: "stop",
        usage: ANSWER_USAGE,
      }),
      send: async () => {
        for await (const chunk of streamTanStackChatRun({
          threadId: "test-thread",
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          userId: null,
          model: testModel,
          adapter: testModel.adapter,
          messages: [{ role: "user", content: "Hello" }],
          analytics: requestAnalytics().forModel(testModel),
        })) {
          if (chunk.type === EventType.RUN_ERROR) {
            throw new InBandRunError({
              message: "The chat run failed",
              cause: chunk,
            });
          }
        }
      },
    },
  } as const;

  type RequestEvent =
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationAttemptFailed;
        attempt: number;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationCompleted;
        attempts: number;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationCancelled;
        attempts: number;
      }
    | ({
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationFailed;
      } & ReturnType<typeof failureOriginOf>);

  const requestEvents = () =>
    // Every other captured event (call records, exceptions) is left out.
    analytics.events.flatMap((captured): RequestEvent[] => {
      if (
        captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationAttemptFailed
      ) {
        return [
          { event: captured.event, attempt: captured.properties.attempt },
        ];
      }
      if (
        captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationCompleted ||
        captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationCancelled
      ) {
        return [
          { event: captured.event, attempts: captured.properties.attempts },
        ];
      }
      if (captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed) {
        return [{ event: captured.event, ...failureOriginOf(captured) }];
      }
      return [];
    });

  const failureOriginOf = ({
    properties,
  }: Extract<
    (typeof analytics.events)[number],
    { event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationFailed }
  >) => {
    switch (properties.failure_origin) {
      case "model_run":
        return {
          failure_origin: properties.failure_origin,
          attempts: properties.attempts,
        };
      case "outside_run":
        return { failure_origin: properties.failure_origin };
      default:
        properties satisfies never;
        return panic("Unhandled failure origin");
    }
  };

  // Every count of failed sends a request can meet: none, some, and every
  // attempt the policy allows.
  const FAILURE_COUNTS = Array.from(
    { length: PROVIDER_REQUEST_ATTEMPTS + 1 },
    (_, failures) => failures,
  );

  const CASES = Object.entries(PATHS).flatMap(([path, sends]) =>
    FAILURE_COUNTS.map((failures) => ({ path, failures, ...sends })),
  );

  test.each(CASES)(
    "$path: $failures failed send(s) record each retried send apart and the request once",
    async ({
      failures,
      failure,
      failureUsage,
      expectFailure,
      answer,
      send,
    }) => {
      for (let sent = 0; sent < failures; sent += 1) {
        queueRun(failure());
      }
      const answered = failures < PROVIDER_REQUEST_ATTEMPTS;
      if (answered) {
        queueRun(answer());
      }

      const outcome = await settle(send);

      const sends = Math.min(failures + 1, PROVIDER_REQUEST_ATTEMPTS);
      expect(providerRequests).toHaveLength(sends);
      if (answered) {
        expect(outcome).toEqual({ type: "answered" });
      } else {
        expectFailure(failureOf(outcome));
      }
      expect(requestEvents()).toEqual([
        ...Array.from({ length: sends - 1 }, (_, index) => ({
          event: SERVER_ANALYTICS_EVENTS.aiGenerationAttemptFailed,
          attempt: index + 1,
        })),
        answered
          ? {
              event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
              attempts: sends,
            }
          : {
              event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
              failure_origin: "model_run",
              attempts: sends,
            },
      ]);
      // Every send keeps its own generation record, a failed one with what
      // it reported consuming, and every reported usage is metered.
      const failedSends = answered ? sends - 1 : sends;
      expect(callRecords()).toEqual([
        ...Array.from({ length: failedSends }, () => ({
          failed: true,
          inputTokens: failureUsage?.promptTokens,
        })),
        ...(answered
          ? [{ failed: false, inputTokens: ANSWER_USAGE.promptTokens }]
          : []),
      ]);
      expect(meteredRows).toHaveLength(
        (failureUsage === undefined ? 0 : failedSends) + (answered ? 1 : 0),
      );
    },
  );

  // A caller that cancels a request after a send was retried ends it: not a
  // failure, but the request still records how it ended.
  test.each([
    {
      path: "text",
      send: async (controller: AbortController) =>
        await generateTextForTestModel({
          abortSignal: controller.signal,
          analytics: requestAnalytics(),
          caching: noCaching,
          finishPolicy: "require-complete",
          organizationId: null,
          userId: null,
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          dataClass: "customer",
          managedAIResidency: "eu",
          orgAIConfig: null,
          prompt: "Say hello.",
          task: "chat",
          serviceTier: "standard",
          tenantWorkspaceIds: [],
        }),
    },
    {
      path: "chat run",
      send: async (controller: AbortController) => {
        for await (const _chunk of streamTanStackChatRun({
          threadId: "test-thread",
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          userId: null,
          model: testModel,
          adapter: testModel.adapter,
          messages: [{ role: "user", content: "Hello" }],
          abortController: controller,
          analytics: requestAnalytics().forModel(testModel),
        })) {
          // Read to the end, as a caller does.
        }
      },
    },
  ])(
    "$path: a request cancelled on its retried send records its cancellation once",
    async ({ send }) => {
      const controller = new AbortController();
      queueRun(unavailableRunError());
      queueRun(cancelledTextRun(["Hel"], controller));

      await settle(async () => await send(controller));

      expect(providerRequests).toHaveLength(2);
      expect(requestEvents()).toEqual([
        {
          event: SERVER_ANALYTICS_EVENTS.aiGenerationAttemptFailed,
          attempt: 1,
        },
        { event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled, attempts: 2 },
      ]);
      // Each send records its model call: the failed one with what it
      // reported, the cancelled one, cut before it reported anything, with
      // its cancellation.
      expect(callRecords()).toEqual([
        { failed: true, inputTokens: FAILED_SEND_USAGE.promptTokens },
        { failed: true, inputTokens: undefined },
      ]);
    },
  );

  // `callbacks` that settle `ended` when a request they serve lets go of its
  // last send.
  const observingEnd = (
    callbacks: TanStackAIAnalyticsCallbacks,
    ended: PromiseWithResolvers<undefined>,
  ): TanStackAIAnalyticsCallbacks => ({
    ...callbacks,
    forModel: (model) => observingEnd(callbacks.forModel(model), ended),
    middlewareFor: (attempt) => {
      attempt.onVerdict((verdict) => {
        if (verdict.type !== "retried") {
          ended.resolve(undefined);
        }
      });
      return callbacks.middlewareFor(attempt);
    },
  });

  // `callbacks` that settle `failed` once a send's failure hook has run.
  const observingFailedSend = (
    callbacks: TanStackAIAnalyticsCallbacks,
    failed: PromiseWithResolvers<undefined>,
  ): TanStackAIAnalyticsCallbacks => ({
    ...callbacks,
    forModel: (model) => observingFailedSend(callbacks.forModel(model), failed),
    middlewareFor: (attempt) => {
      const middleware = callbacks.middlewareFor(attempt);
      return {
        ...middleware,
        onError: async (ctx, info) => {
          await middleware.onError?.(ctx, info);
          failed.resolve(undefined);
        },
      };
    },
  });

  const BAD_REQUEST_BODY = JSON.stringify({
    error: { code: 400, message: "Bad request." },
  });

  const TEXT_REQUEST = {
    caching: noCaching,
    finishPolicy: "require-complete",
    organizationId: null,
    userId: null,
    admission: NO_ORGANIZATION_MODEL_DISPATCH,
    dataClass: "customer",
    managedAIResidency: "eu",
    orgAIConfig: null,
    prompt: "Say hello.",
    task: "chat",
    serviceTier: "standard",
    tenantWorkspaceIds: [],
  } as const;

  // The generation deadline rejects the caller while the request's failed
  // send is still settling (the engine awaits the send's deferred
  // metering): the request records its end once it lets go of the send,
  // and the caller's catch, reporting the deadline the send ran under,
  // records nothing more.
  test("a deadline that cuts a failed send's settling records its failure once", async () => {
    const metering = Promise.withResolvers<undefined>();
    const requestAnalyticsFamily = requestAnalytics(
      metering.promise.then(() => undefined),
    );
    const requestEnded = Promise.withResolvers<undefined>();
    queueRun(
      runErrorRun({
        message: JSON.stringify({
          error: { code: 400, message: "Bad request." },
        }),
        usage: FAILED_SEND_USAGE,
      }),
    );

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          analytics: observingEnd(requestAnalyticsFamily, requestEnded),
          caching: noCaching,
          deadlineMs: 40,
          finishPolicy: "require-complete",
          organizationId: null,
          userId: null,
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          dataClass: "customer",
          managedAIResidency: "eu",
          orgAIConfig: null,
          prompt: "Say hello.",
          task: "chat",
          serviceTier: "standard",
          tenantWorkspaceIds: [],
        }),
    );
    // The caller's own catch, as a deadline-bound caller writes it.
    requestAnalyticsFamily.captureError(failureOf(outcome));
    metering.resolve(undefined);
    await requestEnded.promise;

    expect(failureOf(outcome)).toBeInstanceOf(ModelDeadlineExceededError);
    expect(providerRequests).toHaveLength(1);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    expect(callRecords()).toEqual([
      { failed: true, inputTokens: FAILED_SEND_USAGE.promptTokens },
    ]);
    expect(meteredRows).toHaveLength(1);
  });

  // A caller's catch reports its own request: callbacks shared by concurrent
  // requests (fields drafted in parallel) must not let one request's failure
  // settle another still running.
  test("concurrent requests on one family each record their own end", async () => {
    const family = requestAnalytics();
    const slowEnded = Promise.withResolvers<undefined>();
    const slowSent = Promise.withResolvers<undefined>();
    const slowFails = Promise.withResolvers<undefined>();
    queueRun(
      runErrorRun({
        message: BAD_REQUEST_BODY,
        usage: FAILED_SEND_USAGE,
        heldUntil: slowFails.promise,
        onSent: () => {
          slowSent.resolve(undefined);
        },
      }),
    );
    const slow = settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          analytics: observingEnd(family, slowEnded),
        }),
    );
    await slowSent.promise;

    // The other request fails before it sends: its model never resolves.
    const unresolved = await settle(
      async () =>
        await generateTanStackTextForTask({
          ...TEXT_REQUEST,
          analytics: family,
          resolveTextModel: () => {
            throw new Error("Model resolution failed");
          },
        }),
    );
    family.captureError(failureOf(unresolved));
    slowFails.resolve(undefined);
    const slowOutcome = await slow;
    family.captureError(failureOf(slowOutcome));
    await slowEnded.promise;

    expect(providerRequests).toHaveLength(1);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    // Only the sent request made a call: its record comes from its run,
    // with what the call reported.
    expect(callRecords()).toEqual([
      { failed: true, inputTokens: FAILED_SEND_USAGE.promptTokens },
    ]);
  });

  // The deadline rejects the caller before a slow provider's failure reaches
  // the run: the caller's catch records nothing, and the request records its
  // end, and its send its call, once the cut run settles.
  test("a deadline that rejects before the send's failure arrives keeps the send's call record", async () => {
    const family = requestAnalytics();
    const ended = Promise.withResolvers<undefined>();
    const providerFails = Promise.withResolvers<undefined>();
    queueRun(
      runErrorRun({
        message: BAD_REQUEST_BODY,
        usage: FAILED_SEND_USAGE,
        heldUntil: providerFails.promise,
      }),
    );

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          analytics: observingEnd(family, ended),
          deadlineMs: 40,
        }),
    );
    family.captureError(failureOf(outcome));
    providerFails.resolve(undefined);
    await ended.promise;

    expect(failureOf(outcome)).toBeInstanceOf(ModelDeadlineExceededError);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    // One record, the send's own: its hook names the model the send used
    // and the call's own duration, where the catch knows only the family's
    // configured model. The deadline cut the provider stream before its
    // failure arrived, so the call reported no usage.
    expect(
      analytics.events.flatMap((captured) =>
        captured.event === SERVER_ANALYTICS_EVENTS.aiGeneration
          ? [
              {
                failed: captured.properties["$ai_is_error"] === true,
                model: captured.properties["$ai_model"],
              },
            ]
          : [],
      ),
    ).toEqual([{ failed: true, model: testModel.modelId }]);
  });

  // One deadline bounds two requests (a caller drafting both within one
  // budget): each request records its own end, whether the caller's catch
  // reports the deadline before or after the requests let go of their sends.
  test.each(["catch-first", "run-first"] as const)(
    "a deadline shared by two requests records each request's end (%s)",
    async (ordering) => {
      const family = requestAnalytics();
      const firstEnded = Promise.withResolvers<undefined>();
      const secondEnded = Promise.withResolvers<undefined>();
      const providersFail = Promise.withResolvers<undefined>();
      const heldFailure = () =>
        runErrorRun({
          message: BAD_REQUEST_BODY,
          usage: FAILED_SEND_USAGE,
          heldUntil: providersFail.promise,
        });
      queueRun(heldFailure());
      queueRun(heldFailure());
      const outcome = await settle(
        async () =>
          await withGenerationDeadline(
            { deadlineMs: 40 },
            async (abortSignal, _deadlineAt, generation) =>
              await Promise.all(
                [firstEnded, secondEnded].map(
                  async (ended) =>
                    await generateTextForTestModel({
                      ...TEXT_REQUEST,
                      abortSignal,
                      generation,
                      analytics: observingEnd(family, ended),
                    }),
                ),
              ),
          ),
      );
      const requestsEnd = async () => {
        providersFail.resolve(undefined);
        await Promise.all([firstEnded.promise, secondEnded.promise]);
      };
      switch (ordering) {
        case "catch-first":
          family.captureError(failureOf(outcome));
          await requestsEnd();
          break;
        case "run-first":
          await requestsEnd();
          family.captureError(failureOf(outcome));
          break;
        default:
          ordering satisfies never;
          panic("Unhandled ordering");
      }

      expect(failureOf(outcome)).toBeInstanceOf(ModelDeadlineExceededError);
      expect(providerRequests).toHaveLength(2);
      const cutRequest = {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      } satisfies RequestEvent;
      expect(requestEvents()).toEqual([cutRequest, cutRequest]);
      // One record per send, each from its own hook.
      expect(callRecords().map(({ failed }) => failed)).toEqual([true, true]);
    },
  );

  // The deadline falls before the request sends, while its model resolves:
  // the request's scope records its end, and no call, at the deadline; the
  // caller's catch and the late resolution record nothing more.
  test("a deadline that falls before any send fails its request once, from its scope", async () => {
    const family = requestAnalytics();
    const model = Promise.withResolvers<ResolvedTanStackTextModel>();
    const resolved = Promise.withResolvers<undefined>();

    const outcome = await settle(
      async () =>
        await generateTanStackTextForTask({
          ...TEXT_REQUEST,
          analytics: family,
          deadlineMs: 40,
          resolveTextModel: async () => {
            const resolvedModel = await model.promise;
            resolved.resolve(undefined);
            return resolvedModel;
          },
        }),
    );
    family.captureError(failureOf(outcome));
    // Reported again (a caller that wraps and rethrows), it records nothing
    // more.
    family.captureError(
      new HandlerError({
        status: 502,
        code: "internal_error",
        message: "Generation failed",
        cause: failureOf(outcome),
      }),
    );
    const cutResolution = {
      event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
      failure_origin: "outside_run",
    } satisfies RequestEvent;
    expect(requestEvents()).toEqual([cutResolution]);
    model.resolve(testModel);
    await resolved.promise;
    // The rest of the late resolution is promise work only.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(failureOf(outcome)).toBeInstanceOf(ModelDeadlineExceededError);
    expect(providerRequests).toHaveLength(0);
    expect(requestEvents()).toEqual([cutResolution]);
    expect(callRecords()).toEqual([]);
  });

  // The provider answers without reporting usage: the request still
  // completed.
  test("a request answered without usage records its completion", async () => {
    queueRun(textRun(["Hello"], "stop"));

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          analytics: requestAnalytics(),
        }),
    );

    expect(outcome).toEqual({ type: "answered" });
    expect(requestEvents()).toEqual([
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted, attempts: 1 },
    ]);
    // Its one call record, with no token counts it never reported.
    expect(callRecords()).toEqual([{ failed: false, inputTokens: undefined }]);
  });

  // The answer ends at the output ceiling and the caller requires a whole
  // one: the request fails where it ended, the model call keeps its own
  // record, and the caller's report of the refusal records nothing more.
  test("a finish the caller refuses fails its request once", async () => {
    const family = requestAnalytics();
    queueRun({
      type: "text",
      deltas: ["Hel"],
      finish: "length",
      usage: ANSWER_USAGE,
    });

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({ ...TEXT_REQUEST, analytics: family }),
    );
    const failure = failureOf(outcome);
    family.captureError(failure);

    expect(classifyAIError(failure)).toBe("output_incomplete");
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    expect(
      analytics.events.flatMap((captured) =>
        captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
          ? [captured.properties.failure_kind]
          : [],
      ),
    ).toEqual(["output_incomplete"]);
    expect(callRecords()).toEqual([
      { failed: false, inputTokens: ANSWER_USAGE.promptTokens },
    ]);
  });

  // The signal fires while the request waits to resend its failed send: the
  // request ends there, as the signal says, and the send stays a retried
  // attempt.
  test.each([
    {
      signal: "cancellation",
      reason: () => new DOMException("The caller left", "AbortError"),
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
        attempts: 1,
      },
      failureKind: undefined,
    },
    {
      // A reason that is no object reaches the wait's error only as the
      // innermost cause.
      signal: "cancellation with a plain reason",
      reason: () => "caller left",
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
        attempts: 1,
      },
      failureKind: undefined,
    },
    {
      signal: "deadline",
      reason: () => new DOMException("The deadline passed", "TimeoutError"),
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
      failureKind: "deadline_exceeded",
    },
  ] as const)(
    "a $signal during a retry's wait ends the request there",
    async ({ reason, ending, failureKind }) => {
      const family = requestAnalytics();
      const sendFailed = Promise.withResolvers<undefined>();
      const controller = new AbortController();
      queueRun(
        runErrorRun({
          message: LONG_WAIT_UNAVAILABLE_BODY,
          usage: FAILED_SEND_USAGE,
        }),
      );

      const request = settle(
        async () =>
          await generateTextForTestModel({
            ...TEXT_REQUEST,
            analytics: observingFailedSend(family, sendFailed),
            abortSignal: controller.signal,
          }),
      );
      // From the send's failure to the wait is promise work only; the wait
      // is a timer, so the next turn of the event loop finds the request in it.
      await sendFailed.promise;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      controller.abort(reason());
      family.captureError(failureOf(await request));

      expect(providerRequests).toHaveLength(1);
      expect(requestEvents()).toEqual([
        {
          event: SERVER_ANALYTICS_EVENTS.aiGenerationAttemptFailed,
          attempt: 1,
        },
        ending,
      ]);
      expect(
        analytics.events.flatMap((captured) =>
          captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
            ? [captured.properties.failure_kind]
            : [],
        ),
      ).toEqual(failureKind === undefined ? [] : [failureKind]);
      expect(callRecords()).toEqual([
        { failed: true, inputTokens: FAILED_SEND_USAGE.promptTokens },
      ]);
    },
  );

  // The engine refuses the run before it calls the provider (two tools
  // share a name): the request sent nothing and ends failed outside any
  // run, and records no call.
  test("a request the engine refuses before its run starts records its failure once", async () => {
    const family = requestAnalytics();
    const duplicateTool = () =>
      toolDefinition({ name: "lookup", description: "Look it up" }).server(
        () => ({ found: false }),
      );

    const outcome = await settle(
      async () =>
        await generateTanStackChatObject({
          threadId: "test-thread",
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          userId: null,
          model: testModel,
          adapter: testModel.adapter,
          messages: [{ role: "user", content: "Extract the answer." }],
          tools: [duplicateTool(), duplicateTool()],
          outputSchema: v.strictObject({ answer: v.string() }),
          tenantWorkspaceIds: [],
          analytics: family.forModel(testModel),
        }),
    );
    family.captureError(failureOf(outcome));

    expect(providerRequests).toHaveLength(0);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
    ]);
    expect(callRecords()).toEqual([]);
  });

  // A chat run's reader reports a failure the generation layer rebuilt
  // from the run's own: the thrown one, and the in-band one it projected.
  test.each([
    {
      failure: "thrown",
      run: (): ProviderRun => throwingRun(new Error("socket hang up")),
      inputTokens: undefined,
    },
    {
      failure: "in-band",
      run: (): ProviderRun =>
        runErrorRun({ message: BAD_REQUEST_BODY, usage: FAILED_SEND_USAGE }),
      inputTokens: FAILED_SEND_USAGE.promptTokens,
    },
  ])(
    "a chat run's $failure failure, rebuilt and reported by its reader, records its request once",
    async ({ run, inputTokens }) => {
      const family = requestAnalytics();
      queueRun(run());

      const outcome = await settle(async () => {
        for await (const chunk of streamTanStackChatRun({
          threadId: "test-thread",
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          userId: null,
          model: testModel,
          adapter: testModel.adapter,
          messages: [{ role: "user", content: "Hello" }],
          analytics: family.forModel(testModel),
        })) {
          if (chunk.type === EventType.RUN_ERROR) {
            throw new InBandRunError({
              message: "The chat run failed",
              cause: chunk,
            });
          }
        }
      });
      family.captureError(failureOf(outcome));

      expect(requestEvents()).toEqual([
        {
          event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
          failure_origin: "model_run",
          attempts: 1,
        },
      ]);
      expect(callRecords()).toEqual([{ failed: true, inputTokens }]);
    },
  );

  // The model answered with a tool call, and the send's signal fired while
  // the tool ran: the answered call keeps its one record, and the abort
  // ends the request without recording a model call it did not cut.
  test.each([
    {
      abort: "deadline",
      reason: () =>
        new DOMException("The operation timed out.", "TimeoutError"),
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    },
    {
      abort: "cancellation",
      reason: () => new DOMException("The caller left.", "AbortError"),
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
        attempts: 1,
      },
    },
  ] as const)(
    "a $abort while a tool runs records the answered call once",
    async ({ reason, ending }) => {
      const family = requestAnalytics();
      const controller = new AbortController();
      const adapter: AnyTextAdapter = {
        ...scriptedAdapterBase,
        async *chatStream({ model, runId, threadId }) {
          yield* scriptedTurnChunks(
            {
              type: "step",
              toolCalls: [
                { toolCallId: "lookup", toolName: "lookup", arguments: "{}" },
              ],
              usage: ANSWER_USAGE,
            },
            { index: 0, model, runId: runId ?? "run", threadId },
          );
        },
        structuredOutput: () => panic("No structured output in this test"),
      };
      const tool = toolDefinition({
        name: "lookup",
        description: "Look it up",
      }).server(() => {
        controller.abort(reason());
        return { found: false };
      });

      await settle(async () => {
        for await (const _chunk of streamTanStackChatRun({
          threadId: "test-thread",
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          userId: null,
          model: { ...testModel, adapter },
          adapter,
          messages: [{ role: "user", content: "Hello" }],
          tools: [tool],
          abortController: controller,
          analytics: family.forModel(testModel),
        })) {
          // Read to the end, as a caller does.
        }
      });

      expect(requestEvents()).toEqual([ending]);
      expect(callRecords()).toEqual([
        { failed: false, inputTokens: ANSWER_USAGE.promptTokens },
      ]);
    },
  );

  // The generation layer is the one place a model request is sent again:
  // the engine hands a run error that states a wait (a rate limit) to it
  // after the one call, and refuses a run that could resend a call itself.
  test("the engine never sends a model call again itself", async () => {
    let calls = 0;
    const adapter: AnyTextAdapter = {
      ...scriptedAdapterBase,
      async *chatStream({ model, runId, threadId }) {
        calls += 1;
        // Chunk times play no part in what is sent.
        const timestamp = 0;
        yield {
          type: EventType.RUN_STARTED,
          runId: runId ?? "run",
          threadId,
          model,
          timestamp,
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.RUN_ERROR,
          message: "Rate limited.",
          retryAfterMs: 0,
          usage: FAILED_SEND_USAGE,
          model,
          timestamp,
        } satisfies AdapterYieldChunk;
      },
      structuredOutput: () => panic("No structured output in this test"),
    };
    const run = {
      threadId: "test-thread",
      adapter,
      messages: [{ role: "user" as const, content: "Hello" }],
    };

    const types: string[] = [];
    for await (const chunk of streamChatChunks(run)) {
      types.push(chunk.type);
    }
    expect(calls).toBe(1);
    expect(types).toContain(EventType.RUN_ERROR);

    // An options object wider than its type still carrying `retry`, and a
    // middleware that could call `ctx.retry()`, are refused unsent.
    const withRetry = { ...run, retry: { maxRetries: 1 } };
    const refusals = [
      streamChatChunks(withRetry),
      streamChatChunks({
        ...run,
        middleware: [{ onModelError: () => undefined }],
      }),
    ];
    for (const refused of refusals) {
      expect(
        await rejectionOf(refused[Symbol.asyncIterator]().next()),
      ).toBeInstanceOf(Panic);
    }
    expect(calls).toBe(1);
  });

  // A finished request leaves nothing of its signal with the callbacks
  // that served it, however long they live: any listener they put on it is
  // gone, and the family keeps requests only in weak collections.
  test("the callbacks keep no hold on an ended request's signal", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();
    const added = spyOn(controller.signal, "addEventListener");
    const removed = spyOn(controller.signal, "removeEventListener");
    try {
      const send = openTestSend(controller.signal);
      family.middlewareFor(send.attempt);
      await send.end({ type: "returned" });

      const listeners = added.mock.calls.map(([, listener]) => listener);
      expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(
        listeners,
      );
      expect(requestEvents()).toEqual([
        { event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted, attempts: 1 },
      ]);
    } finally {
      mock.restore();
    }
  });

  // `AbortSignal.timeout` (a document field's per-call bound) aborts with a
  // `DOMException` named `TimeoutError`: the server's deadline failed the
  // request, which its caller did not cancel.
  test("a platform timeout that cuts a send fails its request as past its deadline", async () => {
    const family = requestAnalytics();
    const timer = new AbortController();
    queueRun({
      type: "text",
      deltas: ["Hel"],
      finish: "none",
      abortAfter: timer,
      abortReason: new DOMException("The operation timed out.", "TimeoutError"),
    });

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          abortSignal: timer.signal,
          analytics: family,
        }),
    );
    family.captureError(failureOf(outcome));

    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    expect(
      analytics.events.find(
        (captured) =>
          captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
      )?.properties,
    ).toMatchObject({ failure_kind: "deadline_exceeded" });
  });

  const terminalLatencies = () =>
    analytics.events.flatMap((captured) =>
      captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed ||
      captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationCancelled
        ? [
            {
              event: captured.event,
              latency: captured.properties.latency_bucket,
            },
          ]
        : [],
    );

  // A model's callbacks serve request after request (a chat run's turns,
  // fields drafted in parallel): each request's latency runs from its own
  // start, so a quick end reads as quick however long the callbacks lived
  // before it.
  test("a request's latency runs from its own start, not its callbacks'", async () => {
    const clock = createTestClock();
    const callbacks = requestAnalytics(Promise.resolve(), clock).forModel(
      testModel,
    );
    const readRun = async (abortController?: AbortController) => {
      for await (const chunk of streamTanStackChatRun({
        threadId: "test-thread",
        admission: NO_ORGANIZATION_MODEL_DISPATCH,
        userId: null,
        model: testModel,
        adapter: testModel.adapter,
        messages: [{ role: "user", content: "Hello" }],
        analytics: callbacks,
        ...(abortController === undefined ? {} : { abortController }),
      })) {
        if (chunk.type === EventType.RUN_ERROR) {
          return;
        }
      }
    };
    await clock.advance(31_000);
    queueRun(
      runErrorRun({ message: BAD_REQUEST_BODY, usage: FAILED_SEND_USAGE }),
    );
    await readRun();
    const controller = new AbortController();
    queueRun(cancelledTextRun(["Hel"], controller));
    await settle(async () => {
      await readRun(controller);
    });

    expect(terminalLatencies()).toEqual([
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed, latency: "0_2s" },
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled, latency: "0_2s" },
    ]);
  });

  // The same for requests that end before any send: a failure and a
  // cancellation each measure from their own request's start.
  test("an unsent request's latency runs from its own start, not its callbacks'", async () => {
    const clock = createTestClock();
    const family = requestAnalytics(Promise.resolve(), clock);
    await clock.advance(31_000);
    await settle(
      async () =>
        await resolveRunModel({
          abortSignal: undefined,
          analytics: family,
          generation: undefined,
          resolve: async () =>
            await Promise.reject(new TypeError("No model is available")),
        }),
    );
    const controller = new AbortController();
    controller.abort();
    await settle(
      async () =>
        await resolveRunModel({
          abortSignal: controller.signal,
          analytics: family,
          generation: undefined,
          resolve: async () => await Promise.resolve(testModel),
        }),
    );

    expect(terminalLatencies()).toEqual([
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed, latency: "0_2s" },
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled, latency: "0_2s" },
    ]);
  });

  // `callbacks` whose sends' signal fires, with `reason`, once the send's
  // finish hook has run.
  const abortingAfterFinish = (
    callbacks: TanStackAIAnalyticsCallbacks,
    controller: AbortController,
    reason: unknown,
  ): TanStackAIAnalyticsCallbacks => ({
    ...callbacks,
    forModel: (model) =>
      abortingAfterFinish(callbacks.forModel(model), controller, reason),
    middlewareFor: (attempt) => {
      const middleware = callbacks.middlewareFor(attempt);
      return {
        ...middleware,
        onFinish: async (ctx, info) => {
          await middleware.onFinish?.(ctx, info);
          controller.abort(reason);
        },
      };
    },
  });

  const deadlineReason = () =>
    new DOMException("The deadline passed", "TimeoutError");

  // The deadline fires after the send finished, before its request let go
  // of it: the request completed, and no deadline failure is described.
  test("a deadline after a request's answer leaves its completion alone", async () => {
    const controller = new AbortController();
    queueRun(textRun(["Hello"], "stop"));

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          abortSignal: controller.signal,
          analytics: abortingAfterFinish(
            requestAnalytics(),
            controller,
            deadlineReason(),
          ),
        }),
    );

    expect(outcome).toEqual({ type: "answered" });
    expect(requestEvents()).toEqual([
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted, attempts: 1 },
    ]);
    expect(
      logs.records.filter(
        ({ message }) => message === "tanstack_ai.generation.failed",
      ),
    ).toEqual([]);
  });

  // The caller refuses the finish while the deadline fires: the refusal,
  // which the deadline did not cause, is what failed the request.
  test("a failure the deadline did not cause keeps its own kind", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();
    queueRun({
      type: "text",
      deltas: ["Hel"],
      finish: "length",
      usage: ANSWER_USAGE,
    });

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          abortSignal: controller.signal,
          analytics: abortingAfterFinish(family, controller, deadlineReason()),
        }),
    );
    family.captureError(failureOf(outcome));

    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    expect(
      analytics.events.flatMap((captured) =>
        captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
          ? [captured.properties.failure_kind]
          : [],
      ),
    ).toEqual(["output_incomplete"]);
  });

  // The signal cuts the adapter's call, which rejects with the abort: the
  // engine reports that through its failure hook, never its abort hook. The
  // send still ends as its abort says.
  test.each([
    {
      signal: "cancellation",
      reason: () => new DOMException("The caller left", "AbortError"),
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
        attempts: 1,
      },
      failureKinds: [],
    },
    {
      signal: "deadline",
      reason: deadlineReason,
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
      failureKinds: ["deadline_exceeded"],
    },
  ] as const)(
    "a $signal that rejects the adapter's call ends the request as the abort says",
    async ({ reason, ending, failureKinds }) => {
      const family = requestAnalytics();
      const controller = new AbortController();
      queueRun(abortRejectedRun(controller, reason()));

      const outcome = await settle(
        async () =>
          await generateTextForTestModel({
            ...TEXT_REQUEST,
            abortSignal: controller.signal,
            analytics: family,
          }),
      );
      family.captureError(failureOf(outcome));

      expect(requestEvents()).toEqual([ending]);
      expect(
        analytics.events.flatMap((captured) =>
          captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
            ? [captured.properties.failure_kind]
            : [],
        ),
      ).toEqual([...failureKinds]);
    },
  );

  // The signal fires while the request's model resolves: the request ends
  // there, as its reason says, with its one end recorded, and a resolution
  // that arrives later opens no send. The caller's report of the failure
  // records nothing more.
  test.each([
    {
      signal: "cancellation",
      reason: () => new DOMException("The caller left", "AbortError"),
      failureReason: "generation_cancelled",
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
        attempts: 0,
      },
      failureKinds: [],
    },
    {
      signal: "deadline",
      reason: deadlineReason,
      failureReason: "model_deadline_exceeded",
      ending: {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
      failureKinds: ["deadline_exceeded"],
    },
  ] as const)(
    "a $signal while a request's model resolves ends it once, before any send",
    async ({ reason, failureReason, ending, failureKinds }) => {
      const family = requestAnalytics();
      const controller = new AbortController();
      const model = Promise.withResolvers<ResolvedTanStackTextModel>();

      const outcome = settle(
        async () =>
          await Array.fromAsync(
            streamTanStackTextForTask({
              ...TEXT_REQUEST,
              abortSignal: controller.signal,
              analytics: family,
              resolveTextModel: async () => await model.promise,
            }),
          ),
      );
      controller.abort(reason());
      model.resolve(testModel);
      const failure = failureOf(await outcome);
      family.captureError(failure);

      expect(
        gradeFailure(
          readEvidence(failure),
          failureSink({ event: "generation.test", expected: [] }),
        ),
      ).toMatchObject({ reason: failureReason });
      expect(providerRequests).toHaveLength(0);
      expect(requestEvents()).toEqual([ending]);
      expect(
        analytics.events.flatMap((captured) =>
          captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
            ? [captured.properties.failure_kind]
            : [],
        ),
      ).toEqual([...failureKinds]);
    },
  );

  // A streamed request whose model resolves when the test says, on `signal`.
  const resolvingRequest = (
    family: TanStackAIAnalyticsCallbacks,
    signal: AbortSignal,
  ) => {
    const model = Promise.withResolvers<ResolvedTanStackTextModel>();
    const outcome = settle(
      async () =>
        await Array.fromAsync(
          streamTanStackTextForTask({
            ...TEXT_REQUEST,
            abortSignal: signal,
            analytics: family,
            resolveTextModel: async () => await model.promise,
          }),
        ),
    );
    return {
      resolve: async () => {
        model.resolve(testModel);
        return failureOf(await outcome);
      },
    };
  };

  // Requests that share callbacks and one signal are still separate
  // requests: each records its own end, and reporting their failures again
  // records nothing more.
  test("requests cancelled on one signal before their sends each record their end", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();
    const first = resolvingRequest(family, controller.signal);
    const second = resolvingRequest(family, controller.signal);

    controller.abort(new DOMException("The caller left", "AbortError"));
    const failures = [await first.resolve(), await second.resolve()];
    for (const failure of [...failures, ...failures]) {
      family.captureError(failure);
    }

    expect(requestEvents()).toEqual([
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled, attempts: 0 },
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled, attempts: 0 },
    ]);
  });

  test.each(["in order", "in reverse"] as const)(
    "requests one deadline cuts before their sends each record their end, resolved %s",
    async (order) => {
      const family = requestAnalytics();
      const controller = new AbortController();
      const requests = [
        resolvingRequest(family, controller.signal),
        resolvingRequest(family, controller.signal),
      ];

      controller.abort(deadlineReason());
      for (const request of order === "in order"
        ? requests
        : requests.toReversed()) {
        family.captureError(await request.resolve());
      }

      expect(requestEvents()).toEqual([
        {
          event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
          failure_origin: "outside_run",
        },
        {
          event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
          failure_origin: "outside_run",
        },
      ]);
    },
  );

  // One request is sending as the shared signal fires, the other is still
  // resolving its model: the abort the sent request saw is not the other's
  // end.
  test("a sent and an unsent request cancelled on one signal each record their end", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();
    const unsent = resolvingRequest(family, controller.signal);
    queueRun(cancelledTextRun(["Hel"], controller));

    const sent = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          abortSignal: controller.signal,
          analytics: family,
        }),
    );
    family.captureError(failureOf(sent));
    family.captureError(await unsent.resolve());

    // The unsent request ends as the signal fires; the sent one once its
    // run lets go.
    expect(requestEvents()).toEqual([
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled, attempts: 0 },
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled, attempts: 1 },
    ]);
    expect(providerRequests).toHaveLength(1);
  });

  // A generation's own deadline rejects its caller while its model still
  // resolves: the caller's catch records the end, and the resolution that
  // arrives later records nothing more.
  test("a generation deadline before any send records one end, however late its model resolves", async () => {
    const family = requestAnalytics();
    const model = Promise.withResolvers<ResolvedTanStackTextModel>();
    const resolved = Promise.withResolvers<undefined>();

    const outcome = await settle(
      async () =>
        await generateTanStackTextForTask({
          ...TEXT_REQUEST,
          analytics: family,
          deadlineMs: 40,
          resolveTextModel: async () => {
            const resolvedModel = await model.promise;
            resolved.resolve(undefined);
            return resolvedModel;
          },
        }),
    );
    family.captureError(failureOf(outcome));
    model.resolve(testModel);
    await resolved.promise;
    // The rest of the late resolution is promise work only.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(providerRequests).toHaveLength(0);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
    ]);
  });

  // One generation deadline cuts a request mid-send and another still
  // resolving its model: each records its own end from its scope, whether
  // the caller's catch runs before or after, and the catch adds nothing.
  test.each(["catch-first", "requests-first"] as const)(
    "a generation deadline ends a sending and a resolving request once each (%s)",
    async (ordering) => {
      const family = requestAnalytics();
      const sentEnded = Promise.withResolvers<undefined>();
      const providerFails = Promise.withResolvers<undefined>();
      const model = Promise.withResolvers<ResolvedTanStackTextModel>();
      queueRun(
        runErrorRun({
          message: BAD_REQUEST_BODY,
          usage: FAILED_SEND_USAGE,
          heldUntil: providerFails.promise,
        }),
      );
      const requests: Promise<string>[] = [];
      const outcome = await settle(
        async () =>
          await withGenerationDeadline(
            { deadlineMs: 40 },
            async (abortSignal, _deadlineAt, generation) => {
              requests.push(
                generateTextForTestModel({
                  ...TEXT_REQUEST,
                  abortSignal,
                  generation,
                  analytics: observingEnd(family, sentEnded),
                }),
                generateTanStackTextForTask({
                  ...TEXT_REQUEST,
                  abortSignal,
                  generation,
                  analytics: family,
                  resolveTextModel: async () => await model.promise,
                }),
              );
              return await Promise.all(requests);
            },
          ),
      );
      const requestsEnd = async () => {
        providerFails.resolve(undefined);
        await sentEnded.promise;
        model.resolve(testModel);
        await Promise.allSettled(requests);
      };
      switch (ordering) {
        case "catch-first":
          family.captureError(failureOf(outcome));
          await requestsEnd();
          break;
        case "requests-first":
          await requestsEnd();
          family.captureError(failureOf(outcome));
          break;
        default:
          ordering satisfies never;
          panic("Unhandled ordering");
      }
      family.captureError(failureOf(outcome));

      expect(failureOf(outcome)).toBeInstanceOf(ModelDeadlineExceededError);
      expect(providerRequests).toHaveLength(1);
      const cutSend = {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      } satisfies RequestEvent;
      const endedResolving = {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      } satisfies RequestEvent;
      // Each request's scope records its end as it ends, whenever the catch
      // runs: the resolution's at the deadline, then the cut send's once its
      // provider answers.
      expect(requestEvents()).toEqual([endedResolving, cutSend]);
      // The resolving request ended past its deadline, not cancelled.
      expect(
        analytics.events.flatMap((captured) =>
          captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed &&
          captured.properties.failure_origin === "outside_run"
            ? [captured.properties.failure_kind]
            : [],
        ),
      ).toEqual(["deadline_exceeded"]);
    },
  );

  // The deadline falls while a request waits on its dispatch check, its
  // model resolved and nothing sent: whatever the check decides, the run
  // never reaches the provider, so the request records one end before any
  // send, a deadline failure, and the caller's catch records nothing.
  test.each(["refuses", "admits"] as const)(
    "a generation deadline during a request's dispatch check ends it once (check %s)",
    async (verdict) => {
      const family = requestAnalytics();
      const checking = Promise.withResolvers<undefined>();
      const decided = Promise.withResolvers<Result<void, unknown>>();
      if (verdict === "admits") {
        queueRun(textRun(["Hello"], "stop"));
      }
      const requests: Promise<string>[] = [];

      const outcome = await settle(
        async () =>
          await withGenerationDeadline(
            { deadlineMs: 40 },
            async (abortSignal, _deadlineAt, generation) => {
              const generated = generateTextForTestModel({
                ...TEXT_REQUEST,
                abortSignal,
                generation,
                analytics: family,
                beforeEachDispatch: async () => {
                  checking.resolve(undefined);
                  return await decided.promise;
                },
              });
              requests.push(generated);
              return await generated;
            },
          ),
      );
      await checking.promise;
      family.captureError(failureOf(outcome));
      decided.resolve(
        verdict === "refuses"
          ? Result.err("over its budget")
          : Result.ok(undefined),
      );
      await Promise.allSettled(requests);
      family.captureError(failureOf(outcome));

      expect(providerRequests).toHaveLength(0);
      expect(requestEvents()).toEqual([
        {
          event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
          failure_origin: "outside_run",
        },
      ]);
      expect(
        analytics.events.flatMap((captured) =>
          captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
            ? [captured.properties.failure_kind]
            : [],
        ),
      ).toEqual(["deadline_exceeded"]);
    },
  );

  // The kinds of the requests' failures, in order.
  const failureKinds = () =>
    analytics.events.flatMap((captured) =>
      captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
        ? [captured.properties.failure_kind]
        : [],
    );

  // Each structured request validates its own answer: one that breaks the
  // schema fails that request, and the repair is a request of its own. The
  // failure the caller sees is the last request's, so its catch adds nothing.
  test("a structured answer that breaks its schema fails its own request, and the repair's", async () => {
    const family = requestAnalytics();
    queueRun(objectRun({ answer: 3 }));
    queueRun(objectRun({ answer: 4 }));

    const outcome = await settle(
      async () =>
        await generateTanStackChatObject({
          threadId: "test-thread",
          admission: NO_ORGANIZATION_MODEL_DISPATCH,
          userId: null,
          model: testModel,
          adapter: testModel.adapter,
          messages: [{ role: "user", content: "Extract the answer." }],
          outputSchema: v.strictObject({ answer: v.string() }),
          tenantWorkspaceIds: [],
          analytics: family.forModel(testModel),
        }),
    );
    family.captureError(failureOf(outcome));

    expect(failureOf(outcome)).toBeInstanceOf(ModelOutputInvalidError);
    expect(providerRequests).toHaveLength(2);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    expect(failureKinds()).toEqual(["output_invalid", "output_invalid"]);
  });

  test("a structured answer its repair fixes fails the first request and completes the repair", async () => {
    const family = requestAnalytics();
    queueRun(objectRun({ answer: 3 }));
    queueRun(objectRun({ answer: "ok" }));

    const object = await generateObjectForTestModel({
      ...TEXT_REQUEST,
      outputSchema: v.strictObject({ answer: v.string() }),
      analytics: family,
    });

    expect(object).toEqual({ answer: "ok" });
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted, attempts: 1 },
    ]);
    expect(failureKinds()).toEqual(["output_invalid"]);
  });

  test("a streamed structured answer that breaks its schema fails its request once", async () => {
    const family = requestAnalytics();
    queueRun(objectRun({ answer: 3 }));

    const outcome = await settle(async () => {
      for await (const _event of streamObjectForTestModel({
        ...TEXT_REQUEST,
        outputSchema: v.strictObject({ answer: v.string() }),
        analytics: family,
      })) {
        // Read the stream to its end.
      }
    });
    family.captureError(failureOf(outcome));

    expect(failureOf(outcome)).toBeInstanceOf(ModelOutputInvalidError);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    expect(failureKinds()).toEqual(["output_invalid"]);
  });

  // The streamed answer breaks its schema and the provider would then
  // stall: the request fails as invalid output as the answer arrives,
  // without reading on, and records nothing more when its signal fires.
  test("a streamed answer that breaks its schema fails its request as it arrives", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();
    const raw = JSON.stringify({ answer: 3 });
    const reads = { pastAnswer: false };
    const outcome = await settle(async () => {
      for await (const _event of streamTanStackObjectForTask({
        ...TEXT_REQUEST,
        abortSignal: controller.signal,
        analytics: family,
        outputSchema: v.strictObject({ answer: v.string() }),
        resolveTextModel: () =>
          structuredStreamModel(async function* (signal) {
            yield runStarted;
            yield* partialAnswer(raw);
            yield {
              type: EventType.CUSTOM,
              name: "structured-output.complete",
              value: { object: { answer: 3 }, raw },
            } satisfies StreamChunk;
            reads.pastAnswer = true;
            await untilAborted(signal);
          }),
      })) {
        // Read the stream to its end.
      }
    });
    family.captureError(failureOf(outcome));
    const ended = requestEvents();
    controller.abort(deadlineReason());
    // Anything the run still settles is promise work only.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(failureOf(outcome)).toBeInstanceOf(ModelOutputInvalidError);
    expect(reads.pastAnswer).toBe(false);
    expect(ended).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
    expect(failureKinds()).toEqual(["output_invalid"]);
    expect(requestEvents()).toEqual(ended);
    expect(callRecords().map(({ failed }) => failed)).toEqual([true]);
  });

  // Work a generation's run schedules can open a request after the
  // deadline: that request is not the generation's, which opened none, so
  // the caller's catch records the generation's one end, however often the
  // deadline is reported, and the request records its own.
  test("a request a generation's run starts after its deadline is not the generation's", async () => {
    const family = requestAnalytics();
    const later = Promise.withResolvers<undefined>();
    const idle = Promise.withResolvers<string>();
    const sent = Promise.withResolvers<undefined>();
    const ended = Promise.withResolvers<undefined>();
    const providerFails = Promise.withResolvers<undefined>();
    queueRun(
      runErrorRun({
        message: BAD_REQUEST_BODY,
        usage: FAILED_SEND_USAGE,
        heldUntil: providerFails.promise,
        onSent: () => {
          sent.resolve(undefined);
        },
      }),
    );
    const scheduled: Promise<string>[] = [];

    const outcome = await settle(
      async () =>
        await withGenerationDeadline({ deadlineMs: 40 }, async () => {
          scheduled.push(
            later.promise.then(
              async () =>
                await generateTextForTestModel({
                  ...TEXT_REQUEST,
                  analytics: observingEnd(family, ended),
                }),
            ),
          );
          return await idle.promise;
        }),
    );
    later.resolve(undefined);
    await sent.promise;
    family.captureError(failureOf(outcome));
    family.captureError(failureOf(outcome));
    providerFails.resolve(undefined);
    await ended.promise;
    await Promise.allSettled(scheduled);
    idle.resolve("idle");

    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
  });

  // A request that sent nothing ends as its scope says: after its own
  // cancellation, cancelled; without one, no model request happened.
  test.each(["cancelled", "not cancelled"] as const)(
    "a request that sent nothing and returned records its end (%s)",
    async (cancellation) => {
      const family = requestAnalytics();
      const controller = new AbortController();

      const answer = await withProviderRequest(
        providerRequestScope({
          abortSignal: controller.signal,
          analytics: family,
          generation: undefined,
        }),
        async () => {
          if (cancellation === "cancelled") {
            controller.abort(new DOMException("The caller left", "AbortError"));
          }
          return await Promise.resolve("handled");
        },
      );

      expect(answer).toBe("handled");
      expect(requestEvents()).toEqual(
        cancellation === "cancelled"
          ? [
              {
                event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
                attempts: 0,
              },
            ]
          : [],
      );
    },
  );

  // A generation's handle counts its requests and holds nothing of them.
  test("a generation's handle keeps only a count of its requests", async () => {
    const family = requestAnalytics();
    queueRun(textRun(["Hello"], "stop"));
    const handles: GenerationHandle[] = [];

    await withGenerationDeadline(
      { deadlineMs: 60_000 },
      async (abortSignal, _deadlineAt, generation) => {
        if (generation !== undefined) {
          handles.push(generation);
        }
        return await generateTextForTestModel({
          ...TEXT_REQUEST,
          abortSignal,
          generation,
          analytics: family,
        });
      },
    );

    expect(handles).toStrictEqual([{ opened: 1 }]);
    expect(requestEvents()).toEqual([
      { event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted, attempts: 1 },
    ]);
  });

  // The deadline falls before its generation opened any request: the
  // caller's catch records the generation's one end, once.
  test("a generation deadline before any request opens records one end, from the caller's catch", async () => {
    const family = requestAnalytics();
    const started = Promise.withResolvers<undefined>();

    const outcome = await settle(
      async () =>
        await withGenerationDeadline(
          { deadlineMs: 40 },
          async () => await started.promise,
        ),
    );
    family.captureError(failureOf(outcome));
    family.captureError(failureOf(outcome));
    started.resolve(undefined);

    expect(failureOf(outcome)).toBeInstanceOf(ModelDeadlineExceededError);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
    ]);
  });

  // A caller's own timeout that shares the generation deadline's label is
  // not that deadline: the request it cut records its end, and the
  // caller's report of the timeout, which names no request, is its own.
  test("a caller's timeout labelled like a generation deadline is its own failure", async () => {
    const family = requestAnalytics();
    const ended = Promise.withResolvers<undefined>();
    const providerFails = Promise.withResolvers<undefined>();
    queueRun(
      runErrorRun({
        message: BAD_REQUEST_BODY,
        usage: FAILED_SEND_USAGE,
        heldUntil: providerFails.promise,
      }),
    );

    const outcome = await settle(
      async () =>
        await withTimeout(
          async (abortSignal) =>
            await generateTextForTestModel({
              ...TEXT_REQUEST,
              abortSignal,
              analytics: observingEnd(family, ended),
            }),
          { label: "model generation deadline", timeoutMs: 40 }, // timeout under test
        ),
    );
    providerFails.resolve(undefined);
    await ended.promise;
    family.captureError(failureOf(outcome));

    expect(failureOf(outcome)).toBeInstanceOf(TimeoutError);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
    ]);
  });

  // Two generations share callbacks, each with its own deadline: one cut
  // its request mid-send, the other opened none. Each caller's catch is
  // judged by its own generation.
  test("generations sharing callbacks are judged by their own deadlines", async () => {
    const family = requestAnalytics();
    const ended = Promise.withResolvers<undefined>();
    const providerFails = Promise.withResolvers<undefined>();
    const idle = Promise.withResolvers<undefined>();
    queueRun(
      runErrorRun({
        message: BAD_REQUEST_BODY,
        usage: FAILED_SEND_USAGE,
        heldUntil: providerFails.promise,
      }),
    );

    const [sending, opennone] = await Promise.all([
      settle(
        async () =>
          await generateTextForTestModel({
            ...TEXT_REQUEST,
            analytics: observingEnd(family, ended),
            deadlineMs: 40,
          }),
      ),
      settle(
        async () =>
          await withGenerationDeadline(
            { deadlineMs: 40 },
            async () => await idle.promise,
          ),
      ),
    ]);
    family.captureError(failureOf(sending));
    family.captureError(failureOf(opennone));
    providerFails.resolve(undefined);
    await ended.promise;
    idle.resolve(undefined);

    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
  });

  // A send's answer took long by the request's clock: its request completes
  // after that time, while the model call's own record keeps the call's.
  test("a completed request's latency runs from its own start", async () => {
    let now = 0;
    const clock = { monotonic: () => now };
    const sendTakes = (
      callbacks: TanStackAIAnalyticsCallbacks,
    ): TanStackAIAnalyticsCallbacks => ({
      ...callbacks,
      forModel: (model) => sendTakes(callbacks.forModel(model)),
      middlewareFor: (attempt) => {
        const middleware = callbacks.middlewareFor(attempt);
        // The request's start is recorded; the model call has not started.
        now += 31_000;
        return middleware;
      },
    });
    queueRun(textRun(["Hello"], "stop"));

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          analytics: sendTakes(
            createTanStackAIAnalyticsCallbacks({
              clock,
              dataClass: "customer",
              feature: "test.request-attempts",
              modelTier: MANAGED_MODEL_TIER.standard,
              orgAIConfig: null,
              traceId: "trace-request-latency",
            }),
          ),
        }),
    );

    expect(outcome).toEqual({ type: "answered" });
    expect(
      analytics.events.flatMap((captured) => {
        if (captured.event === SERVER_ANALYTICS_EVENTS.aiGenerationCompleted) {
          return [`request ${captured.properties.latency_bucket}`];
        }
        if (captured.event === SERVER_ANALYTICS_EVENTS.aiGeneration) {
          return [`call ${String(captured.properties["$ai_latency"])}`];
        }
        return [];
      }),
    ).toEqual(["call 0", "request 30s_plus"]);
  });

  // The provider's own timeout rejects the call just as the caller cancels:
  // the rejection does not carry the caller's abort, so the request failed.
  test("a rejection the abort did not cause fails the request, though the signal fired", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();
    queueRun({
      type: "abort-then-throw",
      controller,
      reason: new DOMException("The caller left", "AbortError"),
      error: new DOMException("The provider timed out", "TimeoutError"),
    });

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          abortSignal: controller.signal,
          analytics: family,
        }),
    );
    family.captureError(failureOf(outcome));

    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "model_run",
        attempts: 1,
      },
    ]);
  });

  // The caller refuses the request's first dispatch: no model request
  // happened and the refusal is no model failure, so the request records
  // nothing, even when the caller aborted while its check ran; the caller
  // receives the refusal, and its catch adds nothing.
  test.each(["no abort", "an abort while the check runs"] as const)(
    "a request its caller refuses before its first dispatch records nothing (%s)",
    async (abort) => {
      const family = requestAnalytics();
      const controller = new AbortController();

      const outcome = await settle(
        async () =>
          await generateTextForTestModel({
            ...TEXT_REQUEST,
            abortSignal: controller.signal,
            analytics: family,
            beforeEachDispatch: async () => {
              if (abort === "an abort while the check runs") {
                controller.abort(
                  new DOMException("The caller left", "AbortError"),
                );
              }
              return await Promise.resolve(Result.err("Consent withdrawn"));
            },
          }),
      );
      family.captureError(failureOf(outcome));

      expect(failureOf(outcome)).toBeInstanceOf(DispatchRefusedError);
      expect(providerRequests).toHaveLength(0);
      expect(analytics.events).toEqual([]);
    },
  );

  // The request's own deadline falls while its caller's check runs, and the
  // check refuses: the caller receives the deadline failure, which no other
  // owner records, so the request records it once.
  test("a request refused after its own deadline fell during the check fails at its deadline", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();

    const outcome = await settle(
      async () =>
        await generateTextForTestModel({
          ...TEXT_REQUEST,
          abortSignal: controller.signal,
          analytics: family,
          beforeEachDispatch: async () => {
            controller.abort(deadlineReason());
            return await Promise.resolve(Result.err("Consent withdrawn"));
          },
        }),
    );
    family.captureError(failureOf(outcome));

    expect(providerRequests).toHaveLength(0);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
    ]);
    expect(failureKinds()).toEqual(["deadline_exceeded"]);
  });

  // The request's own failure only coincides with the abort its run fired:
  // the request fails with that error, which the caller receives, and is
  // not counted as cancelled.
  test("an unsent request whose own failure only coincides with an abort fails with it", async () => {
    const family = requestAnalytics();
    const controller = new AbortController();
    const unrelated = new SyntaxError("Unexpected token in the model list");

    const outcome = await settle(
      async () =>
        await withProviderRequest(
          providerRequestScope({
            abortSignal: controller.signal,
            analytics: family,
            generation: undefined,
          }),
          async () => {
            controller.abort();
            return await Promise.reject(unrelated);
          },
        ),
    );
    family.captureError(failureOf(outcome));

    expect(failureOf(outcome)).toBe(unrelated);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
    ]);
  });

  // A caller that builds its run from the model resolves it in a request
  // scope of its own: a resolution that fails, or that a deadline cuts, ends
  // the request once, and one that succeeds leaves the end to the run.
  test("a run's model that fails to resolve ends its request once", async () => {
    const family = requestAnalytics();
    const unavailable = new Error("No model is available");

    const outcome = await settle(
      async () =>
        await resolveRunModel({
          abortSignal: undefined,
          analytics: family,
          generation: undefined,
          resolve: async () => await Promise.reject(unavailable),
        }),
    );
    family.captureError(failureOf(outcome));

    expect(failureOf(outcome)).toBe(unavailable);
    expect(requestEvents()).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        failure_origin: "outside_run",
      },
    ]);
  });

  // Recording the request's end fails: the fault is reported apart, and the
  // caller still receives the error that ended the request.
  test("a fault recording an unsent end leaves the request's own error", async () => {
    const family = createTanStackAIAnalyticsCallbacks({
      analytics: {
        capture: () => {
          throw new TypeError("The analytics transport is down");
        },
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      dataClass: "customer",
      feature: "test.unsent-record-fault",
      modelTier: MANAGED_MODEL_TIER.standard,
      traceId: "trace-unsent-record-fault",
    });
    const unavailable = new Error("No model is available");

    const outcome = await settle(
      async () =>
        await resolveRunModel({
          abortSignal: undefined,
          analytics: family,
          generation: undefined,
          resolve: async () => await Promise.reject(unavailable),
        }),
    );

    expect(failureOf(outcome)).toBe(unavailable);
  });

  test("a run's model that resolves records nothing", async () => {
    const family = requestAnalytics();

    const model = await resolveRunModel({
      abortSignal: undefined,
      analytics: family,
      generation: undefined,
      resolve: async () => await Promise.resolve(testModel),
    });

    expect(model).toBe(testModel);
    expect(analytics.events).toEqual([]);
  });

  // The resolver never settles: the deadline alone ends the request.
  test("a deadline that cuts a run's model resolution ends its request once", async () => {
    const family = requestAnalytics();
    const never = Promise.withResolvers<ResolvedTanStackTextModel>();
    const ended = Promise.withResolvers<undefined>();

    const outcome = await settle(
      async () =>
        await withGenerationDeadline(
          { deadlineMs: 40 },
          async (abortSignal, _deadlineAt, generation) =>
            await resolveRunModel({
              abortSignal,
              analytics: {
                ...family,
                captureUnsentEnd: (end) => {
                  family.captureUnsentEnd(end);
                  ended.resolve(undefined);
                },
              },
              generation,
              resolve: async () => await never.promise,
            }),
        ),
    );
    family.captureError(failureOf(outcome));
    await ended.promise;

    expect(providerRequests).toHaveLength(0);
    expect(failureKinds()).toEqual(["deadline_exceeded"]);
  });

  test("a generation deadline ends a request whose model never resolves, once", async () => {
    const family = requestAnalytics();
    const never = Promise.withResolvers<ResolvedTanStackTextModel>();
    const ended = Promise.withResolvers<undefined>();

    const outcome = await settle(
      async () =>
        await generateTanStackTextForTask({
          ...TEXT_REQUEST,
          analytics: {
            ...family,
            captureUnsentEnd: (end) => {
              family.captureUnsentEnd(end);
              ended.resolve(undefined);
            },
          },
          deadlineMs: 40,
          resolveTextModel: async () => await never.promise,
        }),
    );
    family.captureError(failureOf(outcome));
    await ended.promise;

    expect(providerRequests).toHaveLength(0);
    expect(failureKinds()).toEqual(["deadline_exceeded"]);
  });
});
