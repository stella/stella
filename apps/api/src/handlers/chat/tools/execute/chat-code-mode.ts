import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import {
  renderLazyCatalogEntry,
  type SchemaInput,
  type ServerTool,
  toolDefinition,
  type ToolExecutionContext,
} from "@tanstack/ai";
import {
  type CodeModeTool,
  createCodeMode,
  type CreateCodeModeResult,
  generateTypeStubs,
  type SecretParameterInfo,
  toolsToBindings,
} from "@tanstack/ai-code-mode";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { BUILT_IN_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract";
import type { ChatSourceScope } from "@stll/api-contract";
import {
  CHAT_STEP_LEDGER_KEY,
  chatStepLedgerSchema,
  toChatStepAppRead,
} from "@stll/api-contract/chat-step-ledger";
import { listSkillMetadata } from "@stll/skills";
import { readDocumentedChatReads } from "@stll/skills/frontmatter";

import type { MentionedEntity } from "@/api/handlers/chat/mentioned-entities";
import { corpusResourceCountries } from "@/api/handlers/chat/tools/corpus-resource-countries";
import { scopeCorpusRead } from "@/api/handlers/chat/tools/corpus-scope";
import { isChatScriptRead } from "@/api/handlers/chat/tools/execute/chat-read-script-policy";
import { runChatScriptRead } from "@/api/handlers/chat/tools/execute/chat-script-read-boundary";
import {
  type ChatStepCallSink,
  type ChatStepLedgerRecorder,
  type ChatStepRefScope,
  chatStepRefScope,
  createChatStepLedgerRecorder,
  runRecordedStepCall,
  stepCallSink,
} from "@/api/handlers/chat/tools/execute/chat-step-ledger";
import {
  EAGER_CHAT_READ_TOOLS,
  toDocumentedChatReads,
} from "@/api/handlers/chat/tools/execute/documented-chat-reads";
import {
  createStellaIsolateDriver,
  type CreateStellaIsolateDriverProps,
} from "@/api/handlers/chat/tools/execute/sandbox/code-mode-driver";
import { DEFAULT_SANDBOX_LIMITS } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import {
  buildScriptCallGuide,
  type ScriptCallCatalog,
} from "@/api/handlers/chat/tools/execute/script-call-guide";
import { SCRIPT_FUNCTION_PREFIX } from "@/api/handlers/chat/tools/execute/script-function-name";
import {
  entityNameLookupOf,
  holdReadToMentionedEntities,
} from "@/api/handlers/chat/tools/mentioned-entity-reads";
import {
  type ResolveCurrentChatExecutionContext,
  resolveCurrentChatRegistryContext,
} from "@/api/handlers/chat/tools/registry-adapter/current-execution-context";
import {
  buildMcpContextFromChat,
  type ChatRegistryContextDeps,
} from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import type { RegistryReadToolName } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { READ_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import type { RunRegistryReadToolProps } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { toToolInputSchema } from "@/api/handlers/chat/tools/registry-adapter/tool-input-schema";
import {
  holdReadToSubagentDocuments,
  SUBAGENT_ALL_DOCUMENTS,
  type SubagentDocumentScope,
} from "@/api/handlers/chat/tools/subagent-document-scope";
import {
  recordSubagentRegistryRead,
  type SubagentReadSink,
} from "@/api/handlers/chat/tools/subagent-read-attribution";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import { renderProjectionShape } from "@/api/lib/chat/projection-schema";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import type { ChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import type { ChatToolError } from "@/api/lib/errors/tagged-errors";
import {
  hasToolSchemaInputs,
  isProjectableJsonSchemaInput,
  type WithToolSchemaInputs,
} from "@/api/lib/tanstack-ai-schema";
import { isRecord } from "@/api/lib/type-guards";
import { isMcpDescriptorFeatureEnabled } from "@/api/mcp/feature-access";
import type { McpFeatureAccessContext } from "@/api/mcp/feature-access";
import {
  hiddenMcpDescriptors,
  scopeStaticMcpDescriptorProse,
} from "@/api/mcp/feature-access-prose";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  getChatRegistryToolDefinition,
} from "@/api/mcp/static-tool-definitions";
import { isMcpToolVisibleTo } from "@/api/mcp/tool-visibility";

/**
 * Chat's code-mode surface, projected from the MCP registry.
 *
 * This composes `@tanstack/ai-code-mode`'s layer (generated type stubs, system
 * prompt, `execute_typescript` tool, and lazy-tool discovery) over Stella's
 * hardened sandbox: the driver is `createStellaIsolateDriver`, so every
 * hardening layer survives (see that file), and each read tool is a projection
 * of an `access: "read"` MCP registry handler run through the #1011 registry
 * adapter (`runRegistryReadTool`), so the ref-registry invariant holds — the
 * model and the sandbox only ever see chat refs, never tenant UUIDs. The
 * hand-written org/workspace manifests are not consulted here.
 */

/**
 * The reads a chat script may call, in registry order. Derived from the
 * `as const` registry array so each `access: "read"` element's `name` narrows
 * to the `RegistryReadToolName` union (no cast); the ref-field map decides chat
 * projectability and the read script policy which of those are script
 * functions.
 */
export const scriptEligibleReadToolNames =
  (): readonly RegistryReadToolName[] => {
    const names: RegistryReadToolName[] = [];
    for (const definition of DEFAULT_MCP_TOOL_DEFINITIONS) {
      if (
        definition.access !== "read" ||
        !isMcpToolVisibleTo(definition, "model")
      ) {
        continue;
      }
      if (
        READ_TOOL_REF_FIELD_MAP[definition.name].chatProjectable &&
        isChatScriptRead(definition.name)
      ) {
        names.push(definition.name);
      }
    }
    return names;
  };

export const chatScriptReadToolNames = (
  featureAccessContext?: McpFeatureAccessContext,
): readonly RegistryReadToolName[] =>
  scriptEligibleReadToolNames().filter((name) =>
    isMcpDescriptorFeatureEnabled({
      context: featureAccessContext,
      kind: "tools",
      id: name,
      featureId: getChatRegistryToolDefinition(name)?.featureId,
    }),
  );

/**
 * Every value a script passes is visible to the model-written code, so a read
 * whose input looks like a credential stops the catalog from building: the
 * tool set is built in every chat test, so such an input fails before it
 * merges instead of logging on every turn.
 */
export const refuseSecretScriptParameter = ({
  toolName,
  paramPath,
}: SecretParameterInfo): void => {
  panic(
    `Script read ${toolName} takes ${paramPath.join(".")}, which looks like a secret: keep it server-side.`,
  );
};

/**
 * The `execute_typescript` runner that Stella's sandbox owns unchanged. Passed to
 * `createCodeMode`/`createCodeModeSystemPrompt`: identity transpile (Stella's
 * sandbox owns transpilation and forbidden-syntax rejection, so its taxonomy
 * survives; the driver wraps the source in an async IIFE downstream, which
 * tolerates the top-level `return`/`await` code-mode emits) and the sandbox's own
 * script deadline instead of code-mode's larger default.
 */
const CODE_MODE_RUNTIME_CONFIG = {
  transpile: (code: string) => code,
  timeout: DEFAULT_SANDBOX_LIMITS.maxDurationMs,
  lazyToolsConfig: { includeDescription: "first-sentence" },
  onSecretParameter: refuseSecretScriptParameter,
} as const;

/**
 * The registry description, plus a compact `Returns:` shape derived from the
 * tool's projection schema. Every chat-projectable tool carries a schema, so
 * every advertised read tool gets the line. The runtime strict-parses
 * payloads against the same schema, so the shape the model plans against
 * here is exactly the shape it will receive: this closes the "model guesses
 * output keys and iterates a field that isn't there" failure class.
 */
const chatReadToolDescription = (toolName: RegistryReadToolName): string => {
  const definition =
    getChatRegistryToolDefinition(toolName) ??
    panic(`Chat read tool ${toolName} is missing from the static registry`);
  const entry = READ_TOOL_REF_FIELD_MAP[toolName];
  if (!entry.chatProjectable) {
    // Non-projectable tools never enter the chat catalog
    // (`chatScriptReadToolNames` filters them out); the plain
    // description satisfies the type without inventing a shape.
    return definition.description;
  }
  return `${definition.description}\nReturns: ${renderProjectionShape(entry.projection)}`;
};

type BuildChatReadToolsProps = {
  featureAccessContext?: McpFeatureAccessContext | undefined;
  /** Reads the active skill documents up front, beside the always-eager set. */
  documentedReads: readonly RegistryReadToolName[];
  runReadTool: (toolName: RegistryReadToolName, args: unknown) => unknown;
};

/**
 * Build the read-tool projections in registry order. The server binding is
 * supplied by the caller so the same definitions (names, descriptions, schemas,
 * lazy flags) back both the runtime tools (real registry runner) and the
 * system-prompt variants (no-op runner, never invoked for prompt generation).
 * A read is eager when the base set or the active skill documents it; the
 * two are disjoint by construction (`documented-chat-reads.ts`).
 */
const buildChatReadTools = ({
  featureAccessContext,
  documentedReads,
  runReadTool,
}: BuildChatReadToolsProps): CodeModeTool[] => {
  const hidden = hiddenMcpDescriptors(
    featureAccessContext,
    DEFAULT_MCP_TOOL_DEFINITIONS,
  );
  const eager = new Set<RegistryReadToolName>([
    ...EAGER_CHAT_READ_TOOLS,
    ...documentedReads,
  ]);
  return chatScriptReadToolNames(featureAccessContext).map((toolName) => {
    const definition =
      getChatRegistryToolDefinition(toolName) ??
      panic(`Chat read tool ${toolName} is missing from the static registry`);
    const entry = READ_TOOL_REF_FIELD_MAP[toolName];
    if (!entry.chatProjectable) {
      return panic(`Chat read tool ${toolName} is not projectable`);
    }

    return toolDefinition({
      name: toolName,
      description: scopeStaticMcpDescriptorProse(
        chatReadToolDescription(toolName),
        hidden,
      ),
      inputSchema: toToolInputSchema(definition.inputSchema, entry),
      // Code Mode's latest tool type requires an output schema. The concrete
      // projection is rendered in the description above; exposing the raw
      // Valibot schema here would reintroduce fields that projection strips.
      outputSchema: {},
      lazy: !eager.has(toolName),
    }).server(async (args: unknown) => await runReadTool(toolName, args));
  });
};

/**
 * Runs one projected read for the sandbox: `args` is whatever the script
 * passed, already reduced to a record. Chat binds this to the registry runner
 * behind its defect memo; the playbook-builder eval binds fixtures behind
 * the same runner so a model meets the chat surface (eager `list_matters`,
 * `discover_tools` for every other read, the sandbox, the error envelopes)
 * without a database. `step` takes the read's own answer for the step
 * ledger; a runner with nothing to record leaves it unused.
 */
export type ChatCodeModeReadRunner = (
  toolName: RegistryReadToolName,
  args: Record<string, unknown>,
  step: ChatStepCallSink,
) => Promise<Result<unknown, ChatToolError>>;

type CreateChatCodeModeSurfaceProps = {
  featureAccessContext?: McpFeatureAccessContext | undefined;
  concurrencyKey: string;
  documentedReads: readonly RegistryReadToolName[];
  /** Tells a script that called a name it cannot the call to make instead. */
  nameGuide?: CreateStellaIsolateDriverProps["nameGuide"];
  runReadTool: ChatCodeModeReadRunner;
  /**
   * The matters whose documents a step's ledger may name, and the turn's
   * chat refs it names them by. Without it the ledger names no matter item
   * at all.
   */
  stepLedgerScope?: ChatStepRefScope | undefined;
};

/**
 * The code-mode surface over Stella's sandbox and the chat-projectable read
 * catalog. `buildChatCodeMode` is this with the registry runner bound.
 */
export const createChatCodeModeSurface = ({
  featureAccessContext,
  concurrencyKey,
  documentedReads,
  nameGuide,
  runReadTool,
  stepLedgerScope,
}: CreateChatCodeModeSurfaceProps): CreateCodeModeResult => {
  const tools = buildChatReadTools({
    featureAccessContext,
    documentedReads,
    runReadTool: async (toolName, args) => {
      const result = await runReadTool(
        toolName,
        isRecord(args) ? args : {},
        stepCallSink(),
      );
      return Result.isError(result)
        ? raiseChatToolError(result.error)
        : result.value;
    },
  });
  // Each `execute_typescript` run gets its own ledger, found by the context
  // object the run was handed: code mode passes that same object to
  // `aroundCalls` when the run starts.
  const recorders = new WeakMap<object, ChatStepLedgerRecorder>();
  const codeMode = createCodeMode({
    driver: createStellaIsolateDriver({
      concurrencyKey,
      ...(nameGuide === undefined ? {} : { nameGuide }),
    }),
    tools,
    ...CODE_MODE_RUNTIME_CONFIG,
    aroundCalls: (toolContext) => {
      const recorder =
        toolContext === undefined ? undefined : recorders.get(toolContext);
      return async (call, run) =>
        recorder === undefined
          ? await run()
          : await runRecordedStepCall({
              recorder,
              tool: call.name,
              callArgs: call.args,
              run,
            });
    },
  });
  const tool = withStepLedger({
    tool: codeMode.tool,
    startRun: (toolContext) => {
      const recorder = createChatStepLedgerRecorder(stepLedgerScope);
      recorders.set(toolContext, recorder);
      return recorder;
    },
  });
  return {
    ...codeMode,
    tool,
    tools:
      codeMode.discoveryTool === null ? [tool] : [tool, codeMode.discoveryTool],
    systemPrompt: renderChatReadSystemPrompt(tools),
  };
};

type CodeModeExecuteTool = CreateCodeModeResult["tool"];

/**
 * `execute_typescript` with each run's step ledger on its result
 * (`CHAT_STEP_LEDGER_KEY`). The result schema is code mode's own, widened by
 * the ledger alone: the SDK parses a tool's result against its schema and an
 * object schema would drop the key. The ledger never reaches the model; the
 * provider copy of every message drops it (`stepLedgerFreeProviderMessages`).
 */
const withStepLedger = ({
  tool,
  startRun,
}: {
  tool: CodeModeExecuteTool;
  startRun: (toolContext: ToolExecutionContext) => ChatStepLedgerRecorder;
}): CodeModeExecuteTool => {
  const execute =
    tool.execute ?? panic("code mode's execute_typescript has no execute");
  const outputSchema = tool.outputSchema;
  if (
    outputSchema === undefined ||
    !isProjectableJsonSchemaInput(outputSchema)
  ) {
    return panic("code mode's execute_typescript has no result validator");
  }
  return {
    ...tool,
    outputSchema: withStepLedgerResult(outputSchema),
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // A fresh object per run, so two runs never share a ledger. A run the
      // SDK starts without a context emits nothing, as code mode does then.
      const runContext: ToolExecutionContext =
        context === undefined
          ? { emitCustomEvent: () => undefined }
          : { ...context };
      const recorder = startRun(runContext);
      const result: unknown = await execute(args, runContext);
      return isRecord(result)
        ? { ...result, [CHAT_STEP_LEDGER_KEY]: recorder.ledger() }
        : result;
    },
  };
};

/**
 * `base`'s verdict on `value`. The SDK parses a tool result synchronously, so
 * code mode's validator is synchronous; a promise would be a broken SDK.
 */
const validateNow = (
  base: StandardSchemaV1,
  value: unknown,
): StandardSchemaV1.Result<unknown> => {
  const parsed = base["~standard"].validate(value);
  return parsed instanceof Promise
    ? panic("code mode's result validator is synchronous")
    : parsed;
};

const stepLedgerSchema = toTanStackToolSchema(chatStepLedgerSchema);

type ResultSchema = StandardJSONSchemaV1 & StandardSchemaV1;

/** `schema`'s JSON Schema in one direction, each called by its own name. */
const jsonSchemaIn = (
  schema: StandardJSONSchemaV1,
  direction: "input" | "output",
): StandardJSONSchemaV1.Converter["input"] => {
  const { jsonSchema } = schema["~standard"];
  return (options) =>
    direction === "input"
      ? jsonSchema.input(options)
      : jsonSchema.output(options);
};

/** `base`'s JSON Schema in one direction, naming the ledger as its field. */
const withStepLedgerProperty =
  (
    base: ResultSchema,
    direction: "input" | "output",
  ): StandardJSONSchemaV1.Converter["input"] =>
  (options) => {
    const schema = jsonSchemaIn(base, direction)(options);
    const properties = schema["properties"];
    return {
      ...schema,
      properties: {
        ...(isRecord(properties) ? properties : {}),
        [CHAT_STEP_LEDGER_KEY]: jsonSchemaIn(
          stepLedgerSchema,
          direction,
        )(options),
      },
    };
  };

/** `base`, accepting a valid step ledger beside the fields it reads. */
const withStepLedgerResult = (base: ResultSchema): ResultSchema => ({
  "~standard": {
    ...base["~standard"],
    jsonSchema: {
      input: withStepLedgerProperty(base, "input"),
      output: withStepLedgerProperty(base, "output"),
    },
    validate: (value): StandardSchemaV1.Result<unknown> => {
      if (!isRecord(value) || !Object.hasOwn(value, CHAT_STEP_LEDGER_KEY)) {
        return validateNow(base, value);
      }
      const { [CHAT_STEP_LEDGER_KEY]: ledger, ...result } = value;
      const parsed = validateNow(base, result);
      const parsedLedger = v.safeParse(chatStepLedgerSchema, ledger);
      if (parsed.issues !== undefined || !parsedLedger.success) {
        return (
          parsed.issues === undefined
            ? { issues: [{ message: "Invalid step ledger" }] }
            : parsed
        ) satisfies StandardSchemaV1.FailureResult;
      }
      return isRecord(parsed.value)
        ? {
            value: {
              ...parsed.value,
              [CHAT_STEP_LEDGER_KEY]: parsedLedger.output,
            },
          }
        : parsed;
    },
  },
});

/**
 * Every chat read by its script name: registry `access: "read"` handlers,
 * which run without an approval. Only these may ever run in place of a call
 * a script misspelled.
 */
const CHAT_SCRIPT_READ_FUNCTIONS: ReadonlySet<string> = new Set(
  scriptEligibleReadToolNames().map(
    (toolName) => `${SCRIPT_FUNCTION_PREFIX}${toolName}`,
  ),
);

/** Every tool Stella has, to tell "not offered here" from "not a tool". */
const KNOWN_TOOL_NAMES: readonly string[] = [
  ...new Set([
    ...DEFAULT_MCP_TOOL_DEFINITIONS.map(({ name }) => name),
    ...Object.keys(BUILT_IN_CHAT_TOOL_POLICY_KINDS),
  ]),
];

/** What a turn offers besides scripts, known once its tool set is built. */
export type ChatScriptCallTools = {
  /** Every tool the turn offers as a direct tool call. */
  directTools: readonly string[];
  /** Why a tool is off in this turn, where the turn knows. */
  unavailableReasons: ReadonlyMap<string, string>;
};

type ChatScriptCallCatalogProps = {
  bindingNames: readonly string[];
  turnTools: ChatScriptCallTools;
};

/** The script-call catalog of one `execute_typescript` run in a chat turn. */
export const chatScriptCallCatalog = ({
  bindingNames,
  turnTools,
}: ChatScriptCallCatalogProps): ScriptCallCatalog => {
  const readFunctions = bindingNames.filter((name) =>
    CHAT_SCRIPT_READ_FUNCTIONS.has(name),
  );
  const offered = new Set([
    ...turnTools.directTools,
    ...readFunctions.map((name) => name.slice(SCRIPT_FUNCTION_PREFIX.length)),
  ]);
  return {
    readFunctions,
    directTools: turnTools.directTools,
    unavailableTools: new Map(
      KNOWN_TOOL_NAMES.filter((name) => !offered.has(name)).map((name) => [
        name,
        turnTools.unavailableReasons.get(name),
      ]),
    ),
  };
};

type ChatScriptReadRunnerProps = Omit<
  ChatRegistryContextDeps,
  "pinServerValidatedWorkspaceId"
> & {
  refRegistry: ChatRefRegistry;
  toolDefectMemo: ChatToolDefectMemo;
  /** The turn's source chips; every script read is held to them. */
  sourceScopes?: readonly ChatSourceScope[] | undefined;
  /**
   * What the latest user message links; a script read of a same-named other
   * item is refused (`holdReadToMentionedEntities`).
   */
  mentionedEntities?: readonly MentionedEntity[] | undefined;
  /** A subagent's documents; a read outside them is refused. */
  subagentDocumentScope?: SubagentDocumentScope | undefined;
  /** A subagent run's record of what each answered read showed its model. */
  subagentReads?: SubagentReadSink | undefined;
  /** Rebuild live authority before each registry read in a delayed script. */
  resolveCurrentExecutionContext?: ResolveCurrentChatExecutionContext;
};

type ChatScriptRead = Pick<
  RunRegistryReadToolProps,
  "args" | "onAnswered" | "recordAppRead" | "toolName"
>;

export type ChatScriptReadRunner = (
  read: ChatScriptRead,
) => ReturnType<typeof runRegistryReadTool>;

/**
 * Runs one read as a script of the turn does: under the member's access as
 * it is now, and within the turn's sources, mentions and documents.
 */
export const createChatScriptReadRunner = ({
  sourceScopes = [],
  mentionedEntities = [],
  subagentDocumentScope = SUBAGENT_ALL_DOCUMENTS,
  subagentReads,
  refRegistry,
  resolveCurrentExecutionContext,
  toolDefectMemo,
  ...contextDeps
}: ChatScriptReadRunnerProps): ChatScriptReadRunner => {
  const context = buildMcpContextFromChat(contextDeps);
  const resolveReadContext = async () => {
    if (resolveCurrentExecutionContext === undefined) {
      return Result.ok(context);
    }
    return (
      await resolveCurrentChatRegistryContext({
        contextDeps,
        resolveCurrentExecutionContext,
      })
    ).map(buildMcpContextFromChat);
  };

  return async ({ toolName, args: toolArgs, onAnswered, recordAppRead }) =>
    await runChatScriptRead({
      toolName,
      args: toolArgs,
      toolDefectMemo,
      read: async () => {
        const currentContext = await resolveReadContext();
        if (Result.isError(currentContext)) {
          return Result.err(currentContext.error);
        }
        return await runRegistryReadTool({
          toolName,
          args: toolArgs,
          context: currentContext.value,
          refRegistry,
          recordAppRead,
          onAnswered,
          onReadTargets:
            subagentReads === undefined
              ? undefined
              : (targets) =>
                  recordSubagentRegistryRead({
                    toolName,
                    targets,
                    reads: subagentReads,
                  }),
          scopeArgs: async (args) => {
            const corpusScoped = await scopeCorpusRead({
              scopes: sourceScopes,
              toolName,
              args,
              resolveCountries: corpusResourceCountries,
            });
            if (Result.isError(corpusScoped)) {
              return corpusScoped;
            }
            const documentScoped = holdReadToSubagentDocuments({
              toolName,
              args: corpusScoped.value,
              scope: subagentDocumentScope,
              refRegistry,
            });
            if (Result.isError(documentScoped)) {
              return documentScoped;
            }
            return await holdReadToMentionedEntities({
              toolName,
              args: documentScoped.value,
              mentionedEntities,
              refRegistry,
              entityNameOf: entityNameLookupOf(currentContext.value),
            });
          },
        });
      },
    });
};

type BuildChatCodeModeProps = ChatScriptReadRunnerProps & {
  /** Documented reads of the active skill (`ActiveChatSkillContext`). */
  documentedReads: readonly RegistryReadToolName[];
  /** Read when a script runs, after the turn's tool set is complete. */
  scriptCallTools: () => ChatScriptCallTools;
  /** Keeps the reads a chat app presents for the turn's `show_app`. */
  recordAppRead?: RunRegistryReadToolProps["recordAppRead"];
};

export const buildChatCodeMode = (
  props: BuildChatCodeModeProps,
): CreateCodeModeResult => {
  const { documentedReads, recordAppRead, scriptCallTools, ...readProps } =
    props;
  const { refRegistry } = readProps;
  const runRead = createChatScriptReadRunner(readProps);

  return createChatCodeModeSurface({
    featureAccessContext: buildMcpContextFromChat(readProps),
    concurrencyKey: readProps.userId,
    documentedReads,
    stepLedgerScope: chatStepRefScope({
      refRegistry,
      workspaceIds: readProps.toolWorkspaceIds,
    }),
    runReadTool: async (toolName, args, step) =>
      await runRead({
        toolName,
        args,
        onAnswered: step.answered,
        recordAppRead:
          recordAppRead === undefined
            ? undefined
            : (read) => {
                const appId = recordAppRead(read);
                if (appId !== undefined) {
                  step.keptForApp(
                    toChatStepAppRead({
                      appId,
                      tool: read.toolName,
                      input: read.call.input,
                    }),
                  );
                }
                return appId;
              },
      }),
    // A script that calls a direct tool, an unprefixed read or a tool this
    // chat does not offer is told the call to make instead.
    nameGuide: (bindingNames) =>
      buildScriptCallGuide(
        chatScriptCallCatalog({ bindingNames, turnTools: scriptCallTools() }),
      ),
  });
};

/**
 * The keyed code-mode tool surface chat registers: the `execute_typescript`
 * runner and its `discover_tools` companion, keyed by their own names so the
 * map satisfies the `ChatToolMap` name-equals-key invariant and flows the two
 * tool names into `ChatUITools` for the frontend. `discover_tools` is always
 * present: a skill documents at most `MAX_DOCUMENTED_CHAT_READS` of the reads,
 * so some read is always lazy and code-mode always emits the discovery
 * companion.
 */
export type ChatCodeModeToolMap = {
  execute_typescript: WithToolSchemaInputs<
    ServerTool<SchemaInput, SchemaInput, "execute_typescript">
  >;
  discover_tools: WithToolSchemaInputs<
    ServerTool<SchemaInput, SchemaInput, "discover_tools">
  >;
};

export const CODE_MODE_EXECUTE_TOOL_NAME =
  "execute_typescript" as const satisfies keyof ChatCodeModeToolMap;

export const buildChatCodeModeTools = (
  props: BuildChatCodeModeProps,
): ChatCodeModeToolMap => {
  const { tool, discoveryTool } = buildChatCodeMode(props);
  const discovery =
    discoveryTool ??
    panic(
      "chat code mode always has lazy read tools, so discover_tools must exist",
    );
  // Code Mode types its schemas as TanStack's broad `SchemaInput`; at runtime
  // they are zod validators, which the chat tool boundary accepts.
  if (!hasToolSchemaInputs(tool) || !hasToolSchemaInputs(discovery)) {
    return panic("code mode tool schemas are not chat tool schemas");
  }
  return { execute_typescript: tool, discover_tools: discovery };
};

/** One key per distinct read set: sorted and deduplicated. */
export const codeModePromptVariantKey = (
  documentedReads: readonly RegistryReadToolName[],
): string => [...new Set(documentedReads)].toSorted().join(" ");

const renderChatCodeModeSystemPrompt = (
  documentedReads: readonly RegistryReadToolName[],
  featureAccessContext?: McpFeatureAccessContext,
): string =>
  renderChatReadSystemPrompt(
    buildChatReadTools({
      featureAccessContext,
      documentedReads: [...new Set(documentedReads)].toSorted(),
      runReadTool: () => ({}),
    }),
  );

/** Keep descriptions once, beside the SDK-derived signatures and field docs. */
const renderChatReadSystemPrompt = (tools: CodeModeTool[]): string => {
  const bindings = toolsToBindings(
    tools.filter((tool) => !tool.lazy),
    SCRIPT_FUNCTION_PREFIX,
  );
  const lazyCatalog = tools
    .filter((tool) => tool.lazy)
    .map(
      (tool) =>
        `- ${renderLazyCatalogEntry(`${SCRIPT_FUNCTION_PREFIX}${tool.name}`, tool.description, CODE_MODE_RUNTIME_CONFIG.lazyToolsConfig.includeDescription)}`,
    )
    .join("\n");

  return `## Code Execution Tool

Use \`execute_typescript\` for loops, calculations, transformations, or parallel reads with \`Promise.all\`. For simple operations, call tools directly.
The sandbox has no network or filesystem access. Each execution is independent. All \`external_*\` functions are async: use \`await\`. Return a value to pass results back; \`console.log\` captures debugging logs.

### Available External APIs

\`\`\`typescript
${generateTypeStubs(bindings)}
\`\`\`
${
  lazyCatalog.length === 0
    ? ""
    : `
### Discoverable APIs

Before writing code that calls an undocumented \`external_<name>\`, call \`discover_tools\` with its names for full TypeScript signatures. \`discover_tools\` is a separate tool call, unavailable inside \`execute_typescript\`.

${lazyCatalog}`
}`;
};

let builtInVariants: ReadonlyMap<string, string> | undefined;

/**
 * The variants shipped code declares, rendered once on first use: the base
 * (no skill) and each built-in skill's documented reads, keyed by
 * `codeModePromptVariantKey`. Built-in skills are code, so this set is finite
 * and known; an installed skill's declaration is org data, so its variant is
 * rendered per turn and never retained, and a tenant's skills cannot grow a
 * process-wide table.
 */
export const builtInCodeModePromptVariants = (): ReadonlyMap<
  string,
  string
> => {
  builtInVariants ??= new Map(
    [
      [],
      ...listSkillMetadata().map(
        ({ metadata }) =>
          toDocumentedChatReads(readDocumentedChatReads(metadata)).reads,
      ),
    ].map((reads) => [
      codeModePromptVariantKey(reads),
      renderChatCodeModeSystemPrompt(reads),
    ]),
  );
  return builtInVariants;
};

/**
 * The chat code-mode system-prompt section for a turn whose active skill
 * documents `documentedReads` up front, injected in place of the hand-written
 * `READONLY_API_HINT`. A pure function of the set, so two threads with the
 * same active skill share one string and one prompt-cache key whether or not
 * the variant was rendered before; the built-in table only saves the render.
 * Built from the same `buildChatReadTools` definitions the runtime uses, so
 * the prompt and the registered tools never drift. The no-op runner is never
 * invoked here; `createCodeModeSystemPrompt` only reads the definitions.
 */
export const chatCodeModeSystemPrompt = (
  documentedReads: readonly RegistryReadToolName[],
  featureAccessContext?: McpFeatureAccessContext,
): string => {
  const baseline = chatScriptReadToolNames();
  const offered = chatScriptReadToolNames(featureAccessContext);
  if (
    baseline.length !== offered.length ||
    baseline.some((name, index) => offered[index] !== name)
  ) {
    return renderChatCodeModeSystemPrompt(
      documentedReads,
      featureAccessContext,
    );
  }
  return (
    builtInCodeModePromptVariants().get(
      codeModePromptVariantKey(documentedReads),
    ) ?? renderChatCodeModeSystemPrompt(documentedReads)
  );
};

/** The base variant: no active skill, so only `list_matters` is documented. */
export const CHAT_CODE_MODE_SYSTEM_PROMPT: string = chatCodeModeSystemPrompt(
  [],
);
