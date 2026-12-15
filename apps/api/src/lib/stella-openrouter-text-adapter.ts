import { HTTPClient } from "@openrouter/sdk";
import { createModel, EventType, extendAdapter } from "@tanstack/ai";
import type {
  AdapterYieldChunk,
  ContentPart,
  ReasoningLevel,
} from "@tanstack/ai";
import {
  OPENROUTER_COMBINED_TOOLS_AND_SCHEMA_MODELS,
  OpenRouterTextAdapter,
} from "@tanstack/ai-openrouter";
import type {
  createOpenRouterText,
  OpenRouterConfig,
} from "@tanstack/ai-openrouter";
import {
  resolveDebugOption,
  resolveReasoning,
} from "@tanstack/ai/adapter-internals";
import { Result } from "better-result";

import { withOptionalsNullable } from "@stll/agent-input";
import {
  BYOK_MODEL_OPTIONS,
  getAdapterReasoning,
  getCombinedToolsAndSchema,
  getOpenRouterJsonObjectOnly,
  resolveReasoningEffort,
} from "@stll/ai-catalog";
import type {
  AdapterReasoning,
  ReasoningEffort,
  ResolvedReasoningEffort,
} from "@stll/ai-catalog";
import { Temporal } from "@stll/time";

import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { checkManagedOpenRouterModel } from "@/api/lib/chat/managed-provider-checks";
import type { ManagedOpenRouterCredential } from "@/api/lib/chat/openrouter-credential";
import {
  assertManagedOpenRouterModel,
  fetchManagedOpenRouterCompletion,
  MANAGED_PROVIDER_UNAVAILABLE_CODE,
  managedProviderUnavailable,
  PROVIDER_DATA_POLICY,
  withoutModelVariant,
} from "@/api/lib/chat/provider-data-policy";
import { retryHintEvidence } from "@/api/lib/errors/provider-retry-evidence";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  readEvidence,
  readProviderStatus,
} from "@/api/lib/observability/failure-evidence";
import { isRecord } from "@/api/lib/type-guards";

type OpenRouterModel = Parameters<typeof createOpenRouterText>[0];
type OpenRouterTextOptions = Parameters<
  OpenRouterTextAdapter<OpenRouterModel>["chatStream"]
>[0];

type OpenRouterStructuredOptions = Parameters<
  OpenRouterTextAdapter<OpenRouterModel>["structuredOutput"]
>[0];

type OpenRouterCombinedOptions = Parameters<
  OpenRouterTextAdapter<OpenRouterModel>["supportsCombinedToolsAndSchema"]
>[0];

/** The id before a `:variant` suffix (`:free`, `:nitro`), else the id. */
const withoutVariant = (id: string): string => {
  const variantIndex = id.indexOf(":");
  return variantIndex === -1 ? id : id.slice(0, variantIndex);
};

/** Every model a request may route to, as the adapter reads them: the
 *  model with its `variant` suffix, then the `models` fallbacks. */
const routedModelIds = (
  model: string,
  options: unknown,
): [primary: string, ...fallbacks: string[]] => {
  const record = isRecord(options) ? options : {};
  const variant = record["variant"];
  const models = record["models"];
  return [
    typeof variant === "string" && variant !== ""
      ? `${model}:${variant}`
      : model,
    ...(Array.isArray(models)
      ? models.filter((id): id is string => typeof id === "string")
      : []),
  ];
};

/** The catalog's answer for an offered id: it combines tools and a schema
 *  and takes more than JSON mode. */
const declaredForId = (modelId: string): boolean | undefined => {
  const combined = getCombinedToolsAndSchema({
    provider: "openrouter",
    modelId,
  });
  const jsonObjectOnly = getOpenRouterJsonObjectOnly(modelId);
  return combined === undefined || jsonObjectOnly === undefined
    ? undefined
    : combined && !jsonObjectOnly;
};

/** The catalog's answer for an offered id, or for an offered model with a
 *  `:variant`; `undefined` for any other id. */
const declaredCombined = (id: string): boolean | undefined => {
  const base = withoutVariant(id);
  return declaredForId(id) ?? (base === id ? undefined : declaredForId(base));
};

/** Whether the adapter's table names the id, or its model without the
 *  `:variant`, as the adapter reads it. */
const inCombinedTable = (id: string): boolean =>
  OPENROUTER_COMBINED_TOOLS_AND_SCHEMA_MODELS.has(id) ||
  OPENROUTER_COMBINED_TOOLS_AND_SCHEMA_MODELS.has(withoutVariant(id));

const formatType = (format: unknown): unknown =>
  isRecord(format) ? format["type"] : undefined;

/** Whether the caller asked for JSON mode, which never combines. */
const asksForJsonObject = (options: unknown): boolean => {
  const record = isRecord(options) ? options : {};
  const text = record["text"];
  return (
    formatType(record["responseFormat"]) === "json_object" ||
    formatType(isRecord(text) ? text["format"] : undefined) === "json_object"
  );
};

/** The effort a level sends: `off` is always `none` on OpenRouter. */
const openRouterEffort = (
  level: ReasoningLevel,
  reasoning: AdapterReasoning,
): ReasoningEffort | undefined =>
  level === "off" ? "none" : reasoning.levels[level];

/**
 * `options` with `chat({ reasoning })` answered from the catalog's levels
 * for an offered model, as the `reasoning.effort` the adapter would send
 * from its own table (`off` is always `none` on OpenRouter). Any other id
 * keeps the adapter's table.
 */
const withCatalogReasoning = (
  options: OpenRouterTextOptions,
): OpenRouterTextOptions => {
  const { reasoning: request, ...rest } = options;
  const reasoning = getAdapterReasoning({
    provider: "openrouter",
    modelId: options.model,
  });
  if (request === undefined || reasoning === undefined) {
    return options;
  }
  const resolved =
    reasoning === false ? undefined : resolveReasoning(request, reasoning);
  const requested =
    resolved === undefined || reasoning === false
      ? undefined
      : openRouterEffort(resolved.level, reasoning);
  const effort =
    requested === undefined
      ? null
      : resolveReasoningEffort({ modelId: options.model, requested });
  if (effort === null) {
    return rest;
  }
  const modelOptions: OpenRouterTextOptions["modelOptions"] & {
    reasoning: { effort: ResolvedReasoningEffort };
  } = { ...rest.modelOptions, reasoning: { effort } };
  return { ...rest, modelOptions };
};

const DATA_URL_PREFIX = "data:";

const documentFilename = (part: ContentPart): string | undefined => {
  if (
    part.type !== "document" ||
    typeof part.metadata !== "object" ||
    part.metadata === null ||
    !("filename" in part.metadata) ||
    typeof part.metadata.filename !== "string"
  ) {
    return undefined;
  }
  return part.metadata.filename;
};

/**
 * Stable OpenRouter Chat Completions adapter with document serialization.
 *
 * The upstream adapter intentionally rejects inline documents even though the
 * OpenRouter SDK and Chat Completions API support the `file`/`file_data` wire
 * shape. Keep this override narrow so every other modality and stream behavior
 * remains on the stable upstream adapter.
 */
export class StellaOpenRouterTextAdapter extends OpenRouterTextAdapter<OpenRouterModel> {
  constructor(config: OpenRouterConfig, model: OpenRouterModel) {
    super(config, model);
    const sendRequest = this.orClient.chat.send.bind(this.orClient.chat);
    type SendRequest = Parameters<typeof sendRequest>[0];
    type SendOptions = Parameters<typeof sendRequest>[1];
    type SendResponse = Awaited<ReturnType<typeof sendRequest>>;
    type SendStreamResponse = Extract<SendResponse, AsyncIterable<unknown>>;
    function sendWithRequestId(
      request: SendRequest & { chatRequest: { stream?: false | undefined } },
      options?: SendOptions,
    ): Promise<Exclude<SendResponse, SendStreamResponse>>;
    function sendWithRequestId(
      request: SendRequest & { chatRequest: { stream: true } },
      options?: SendOptions,
    ): Promise<SendStreamResponse>;
    function sendWithRequestId(
      request: SendRequest,
      options?: SendOptions,
    ): Promise<SendResponse>;
    async function sendWithRequestId(
      request: SendRequest,
      options?: SendOptions,
    ) {
      const result = await Result.tryPromise({
        try: async () => await sendRequest(request, options),
        catch: (error) => {
          if (!isRecord(error) || !(error["rawResponse"] instanceof Response)) {
            return error;
          }
          const { headers } = error["rawResponse"];
          const requestId =
            headers.get("x-request-id") ?? headers.get("request-id");
          const retryHints = retryHintEvidence(headers);
          if (requestId === null && retryHints.headers === undefined) {
            return error;
          }
          // The adapter carries provider-owned evidence through rawEvent.
          // Project the request id and the retry hints here, while the SDK
          // response is available.
          Object.defineProperty(error, "rawEvent", {
            configurable: true,
            value: {
              ...(requestId === null ? {} : { requestId }),
              ...retryHints,
              status: readProviderStatus(error)?.status,
              cause: error["rawEvent"] ?? error["error"] ?? error["metadata"],
            },
          });
          return error;
        },
      });
      if (Result.isError(result)) {
        throw result.error;
      }
      return result.value;
    }
    this.orClient.chat.send = sendWithRequestId;
  }

  // Some routes treat every declared tool field as one to fill, and write ""
  // or invented text into an optional one. On the wire an optional field
  // also admits null, so the model can say "not set"; the stream contract
  // reads each call against the declared schema, which drops that null.
  // `chat({ reasoning })` takes an offered model's levels from the catalog.
  protected override mapOptionsToRequest(options: OpenRouterTextOptions) {
    return super.mapOptionsToRequest({
      ...withCatalogReasoning(options),
      tools: options.tools?.map((tool) =>
        tool.inputSchema === undefined
          ? tool
          : { ...tool, inputSchema: withOptionalsNullable(tool.inputSchema) },
      ),
    });
  }

  /**
   * The adapter's rule (no JSON mode; every routed model combines tools and
   * a schema), with each offered model's answer taken from the catalog.
   * The adapter judges every other id. Only when the model is one its table
   * does not name, a fallback is judged by that table alone, and a
   * `:variant` the table names only by its base model does not combine:
   * that variant may take JSON mode only.
   */
  override supportsCombinedToolsAndSchema(
    modelOptions?: OpenRouterCombinedOptions,
  ): boolean {
    if (asksForJsonObject(modelOptions)) {
      return false;
    }
    const [primary, ...fallbacks] = routedModelIds(this.model, modelOptions);
    const declared = fallbacks.map(declaredCombined);
    if (declared.includes(false)) {
      return false;
    }
    const undeclared = fallbacks.filter(
      (_, index) => declared[index] === undefined,
    );
    const primaryDeclared = declaredCombined(primary);
    if (primaryDeclared === false) {
      return false;
    }
    if (primaryDeclared === true && undeclared.length === 0) {
      return true;
    }
    // The adapter judges the model with every fallback the catalog leaves
    // open. For an offered model the table names, its answer for the model
    // matches the catalog's (adapter-model-metadata.test.ts).
    if (primaryDeclared === undefined || inCombinedTable(primary)) {
      const open = new Set(undeclared);
      const models = modelOptions?.models;
      return super.supportsCombinedToolsAndSchema(
        modelOptions === undefined ||
          models === undefined ||
          undeclared.length === fallbacks.length
          ? modelOptions
          : { ...modelOptions, models: models.filter((id) => open.has(id)) },
      );
    }
    return undeclared.every((id) =>
      OPENROUTER_COMBINED_TOOLS_AND_SCHEMA_MODELS.has(id),
    );
  }

  protected override convertContentPart(part: ContentPart) {
    if (part.type !== "document") {
      return super.convertContentPart(part);
    }

    const mimeType = part.source.mimeType || "application/octet-stream";
    const fileData =
      part.source.type === "data" &&
      !part.source.value.startsWith(DATA_URL_PREFIX)
        ? `data:${mimeType};base64,${part.source.value}`
        : part.source.value;
    const filename = documentFilename(part);

    return {
      type: "file" as const,
      file: {
        fileData,
        ...(filename === undefined ? {} : { filename }),
      },
    };
  }
}

/**
 * The SDK sends each request once. The generation layer owns every retry
 * (`provider-retry-policy.ts`), so each send passes the checks it makes
 * before a dispatch; the SDK's own default would retry a 5xx for up to an
 * hour below them.
 */
const OPENROUTER_RETRY: NonNullable<OpenRouterConfig["retryConfig"]> = {
  strategy: "none",
};

const OPENROUTER_DATA_REGION_FILTER = "Filter by Data Region";

const isManagedProviderRefusal = (error: unknown): boolean => {
  const status = readProviderStatus(error)?.status;
  if (status === 402) {
    return true;
  }
  if (status !== 404 || typeof error !== "object" || error === null) {
    return false;
  }
  const body =
    "error" in error && typeof error.error === "object" && error.error !== null
      ? error.error
      : error;
  if (
    !("metadata" in body) ||
    typeof body.metadata !== "object" ||
    body.metadata === null ||
    !("failed_routing_step" in body.metadata) ||
    body.metadata.failed_routing_step !== OPENROUTER_DATA_REGION_FILTER
  ) {
    return false;
  }
  return true;
};

const checkManagedOpenRouterRequest = (
  options: OpenRouterTextOptions,
  residency: ManagedAIResidency,
): Result<void, HandlerError<503>> => {
  const selection = assertManagedOpenRouterModel(options.model);
  if (Result.isError(selection)) {
    return selection;
  }
  return checkManagedOpenRouterModel(
    withoutModelVariant(options.model),
    residency,
  );
};

type ManagedRoutingOptions = {
  stream: AsyncIterable<AdapterYieldChunk>;
  options: OpenRouterTextOptions;
  managedAIResidency: ManagedAIResidency;
};

const withManagedRequestEligibility = async function* ({
  stream,
  options,
  managedAIResidency,
}: ManagedRoutingOptions): AsyncGenerator<AdapterYieldChunk> {
  const eligibility = checkManagedOpenRouterRequest(
    options,
    managedAIResidency,
  );
  if (Result.isError(eligibility)) {
    yield {
      type: EventType.RUN_STARTED,
      runId: Bun.randomUUIDv7(),
      threadId: options.threadId,
      model: options.model,
      timestamp: Temporal.Now.instant().epochMilliseconds,
      ...(options.parentRunId === undefined
        ? {}
        : { parentRunId: options.parentRunId }),
    };
    yield {
      type: EventType.RUN_ERROR,
      model: options.model,
      timestamp: Temporal.Now.instant().epochMilliseconds,
      message: eligibility.error.message,
      code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
      error: {
        message: eligibility.error.message,
        code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
      },
    };
    return;
  }
  yield* withManagedProviderErrors(stream, isManagedProviderRefusal);
};

const withManagedProviderErrors = async function* (
  stream: AsyncIterable<AdapterYieldChunk>,
  isUnavailable: (error: unknown) => boolean,
): AsyncGenerator<AdapterYieldChunk> {
  for await (const chunk of stream) {
    if (
      chunk.type !== EventType.RUN_ERROR ||
      chunk.code === "aborted" ||
      (chunk.code !== MANAGED_PROVIDER_UNAVAILABLE_CODE &&
        !isUnavailable(chunk.rawEvent ?? chunk))
    ) {
      yield chunk;
      continue;
    }
    const error = managedProviderUnavailable("openrouter");
    const sanitizedChunk: Omit<typeof chunk, "rawEvent"> & {
      rawEvent?: unknown;
    } = chunk;
    const { rawEvent: _rawEvent, ...event } = sanitizedChunk;
    yield {
      ...event,
      message: error.message,
      code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
      error: {
        message: error.message,
        code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
      },
    };
  }
};

const INSTANCE_DEBUG_LOGGER = {
  group: () => undefined,
  groupEnd: () => undefined,
  log: () => undefined,
} satisfies NonNullable<OpenRouterConfig["debugLogger"]>;

class InstanceOpenRouterTextAdapter extends StellaOpenRouterTextAdapter {
  private readonly credential: ManagedOpenRouterCredential;
  constructor(
    config: OpenRouterConfig,
    model: OpenRouterModel,
    credential: ManagedOpenRouterCredential,
  ) {
    // A truthy logger also prevents OPENROUTER_DEBUG from enabling SDK logs.
    super(
      {
        ...config,
        debugLogger: INSTANCE_DEBUG_LOGGER,
        httpClient: new HTTPClient({
          fetcher: async (
            input: Request | URL | string,
            init?: RequestInit,
          ) => {
            const request =
              input instanceof Request
                ? input
                : new Request(input.toString(), init);
            const result = await fetchManagedOpenRouterCompletion(request);
            if (Result.isError(result)) {
              throw result.error;
            }
            return result.value;
          },
        }),
      },
      model,
    );
    // Normalize after the SDK promise settles; rejecting its internal result
    // promise leaves a second APIPromise branch unhandled.
    const sendRequest = this.orClient.chat.send.bind(this.orClient.chat);
    type SendRequest = Parameters<typeof sendRequest>[0];
    type SendOptions = Parameters<typeof sendRequest>[1];
    type SendResponse = Awaited<ReturnType<typeof sendRequest>>;
    type SendStreamResponse = Extract<SendResponse, AsyncIterable<unknown>>;
    function sendManagedRequest(
      request: SendRequest & { chatRequest: { stream?: false | undefined } },
      options?: SendOptions,
    ): Promise<Exclude<SendResponse, SendStreamResponse>>;
    function sendManagedRequest(
      request: SendRequest & { chatRequest: { stream: true } },
      options?: SendOptions,
    ): Promise<SendStreamResponse>;
    function sendManagedRequest(
      request: SendRequest,
      options?: SendOptions,
    ): Promise<SendResponse>;
    async function sendManagedRequest(
      request: SendRequest,
      options?: SendOptions,
    ) {
      const result = await Result.tryPromise({
        try: async () => await sendRequest(request, options),
        catch: (error) =>
          readEvidence(error).nodes.some(
            ({ code }) => code === MANAGED_PROVIDER_UNAVAILABLE_CODE,
          )
            ? managedProviderUnavailable("openrouter")
            : error,
      });
      if (Result.isError(result)) {
        throw result.error;
      }
      return result.value;
    }
    this.orClient.chat.send = sendManagedRequest;
    this.credential = credential;
  }

  private readonly isFederatedCredentialRefusal = (error: unknown): boolean => {
    if (this.credential.type !== "federated") {
      return false;
    }
    if (readProviderStatus(error)?.status === 401) {
      this.credential.invalidate();
      return true;
    }
    return false;
  };

  override chatStream(options: OpenRouterTextOptions) {
    return withManagedProviderErrors(
      super.chatStream({ ...options, logger: resolveDebugOption(false) }),
      (error) =>
        this.isFederatedCredentialRefusal(error) ||
        isManagedProviderRefusal(error),
    );
  }

  override structuredOutputStream(options: OpenRouterStructuredOptions) {
    return withManagedProviderErrors(
      super.structuredOutputStream({
        ...options,
        chatOptions: {
          ...options.chatOptions,
          logger: resolveDebugOption(false),
        },
      }),
      (error) =>
        this.isFederatedCredentialRefusal(error) ||
        isManagedProviderRefusal(error),
    );
  }

  override async structuredOutput(options: OpenRouterStructuredOptions) {
    const result = await Result.tryPromise({
      try: async () =>
        await super.structuredOutput({
          ...options,
          chatOptions: {
            ...options.chatOptions,
            logger: resolveDebugOption(false),
          },
        }),
      catch: (error) =>
        this.isFederatedCredentialRefusal(error)
          ? managedProviderUnavailable("openrouter")
          : error,
    });
    if (Result.isError(result)) {
      throw result.error;
    }
    return result.value;
  }

  protected override mapOptionsToRequest(options: OpenRouterTextOptions) {
    const { models: _models, ...modelOptions } = options.modelOptions ?? {};
    return super.mapOptionsToRequest({ ...options, modelOptions });
  }
}

class ManagedOpenRouterTextAdapter extends InstanceOpenRouterTextAdapter {
  private readonly residency: ManagedAIResidency;

  constructor(
    config: OpenRouterConfig,
    {
      model,
      managedAIResidency,
      credential,
    }: {
      model: OpenRouterModel;
      managedAIResidency: ManagedAIResidency;
      credential: ManagedOpenRouterCredential;
    },
  ) {
    super(config, model, credential);
    this.residency = managedAIResidency;
  }
  override chatStream(options: OpenRouterTextOptions) {
    return withManagedRequestEligibility({
      stream: super.chatStream(options),
      options,
      managedAIResidency: this.residency,
    });
  }

  override structuredOutputStream(options: OpenRouterStructuredOptions) {
    return withManagedRequestEligibility({
      stream: super.structuredOutputStream(options),
      options: options.chatOptions,
      managedAIResidency: this.residency,
    });
  }

  override async structuredOutput(options: OpenRouterStructuredOptions) {
    const eligibility = checkManagedOpenRouterRequest(
      options.chatOptions,
      this.residency,
    );
    if (Result.isError(eligibility)) {
      throw eligibility.error;
    }
    const result = await Result.tryPromise({
      try: async () => await super.structuredOutput(options),
      catch: (error) =>
        isManagedProviderRefusal(error)
          ? managedProviderUnavailable("openrouter")
          : error,
    });
    if (Result.isError(result)) {
      throw result.error;
    }
    return result.value;
  }

  protected override mapOptionsToRequest(options: OpenRouterTextOptions) {
    const model = withoutModelVariant(options.model);
    const {
      plugins: _plugins,
      variant: _variant,
      ...modelOptions
    } = options.modelOptions ?? {};
    const request = super.mapOptionsToRequest({
      ...options,
      model,
      modelOptions,
    });
    return {
      ...request,
      provider: {
        ...request.provider,
        ...PROVIDER_DATA_POLICY.customer.openrouter.provider,
      },
    };
  }
}

/**
 * Every model the catalog offers, admitted beside the ones the adapter lists
 * into the factories' types the way TanStack admits custom models
 * (`extendAdapter`, which changes nothing at run time).
 */
const OFFERED_OPENROUTER_MODELS = BYOK_MODEL_OPTIONS.openrouter.map((modelId) =>
  createModel(modelId, ["text"] as const),
);

type ManagedAdapterOptions = Omit<
  ConstructorParameters<typeof ManagedOpenRouterTextAdapter>[1],
  "model"
>;

const managedOpenRouterText = extendAdapter(
  (
    model: OpenRouterModel,
    config: OpenRouterConfig,
    options: ManagedAdapterOptions,
  ) => new ManagedOpenRouterTextAdapter(config, { model, ...options }),
  OFFERED_OPENROUTER_MODELS,
);

const stellaOpenRouterText = extendAdapter(
  (model: OpenRouterModel, config: OpenRouterConfig) =>
    new StellaOpenRouterTextAdapter(config, model),
  OFFERED_OPENROUTER_MODELS,
);

/** A model id stella's OpenRouter factories take. */
type StellaOpenRouterModel = Parameters<typeof stellaOpenRouterText>[0];

type ManagedOpenRouterTextOptions = {
  model: StellaOpenRouterModel;
  managedAIResidency: ManagedAIResidency;
} & (
  | { apiKey: string; credential?: never }
  | { credential: ManagedOpenRouterCredential; apiKey?: never }
);

type ManagedOpenRouterTextResult = Result<
  StellaOpenRouterTextAdapter,
  HandlerError<503>
>;

export const createManagedOpenRouterText = (
  options: ManagedOpenRouterTextOptions,
): ManagedOpenRouterTextResult => {
  const eligibility = assertManagedOpenRouterModel(options.model);
  if (Result.isError(eligibility)) {
    return eligibility;
  }
  const credential = options.credential ?? {
    type: "static" as const,
    apiKey: options.apiKey,
  };
  return Result.ok(
    managedOpenRouterText(
      options.model,
      {
        apiKey: credential.apiKey,
        retryConfig: OPENROUTER_RETRY,
        serverURL:
          PROVIDER_DATA_POLICY.customer.openrouter.serverURLs[
            options.managedAIResidency
          ],
      },
      { managedAIResidency: options.managedAIResidency, credential },
    ),
  );
};

export const createStellaOpenRouterText = (
  model: StellaOpenRouterModel,
  apiKey: string,
  config?: Omit<OpenRouterConfig, "apiKey">,
): StellaOpenRouterTextAdapter =>
  stellaOpenRouterText(model, {
    apiKey,
    retryConfig: OPENROUTER_RETRY,
    ...config,
  });
