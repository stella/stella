import { panic } from "better-result";
import type * as v from "valibot";

import type { McpDefaultResourceScope } from "@stll/api-contract";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";

import { SUGGEST_CHANGES_TOOL_NAME } from "@/api/handlers/chat/tools/folio-agent-tools";
import { unreachable } from "@/api/lib/errors/tagged-errors";
import { BILLING_TOOL_SET } from "@/api/mcp/billing-tools";
import { CAPABILITY_TOOL_SET } from "@/api/mcp/capability-tools";
import { CASE_LAW_COURT_CATALOG_TOOL_SET } from "@/api/mcp/case-law-court-catalog-tool";
import { LAW_COMPAT_TOOL_SET } from "@/api/mcp/compat-law-tools";
import { COMPAT_TOOL_SET } from "@/api/mcp/compat-tools";
import {
  MCP_ANONYMIZED_SCOPE_BY_DEFAULT_SCOPE,
  MCP_DEFAULT_RESOURCE_SCOPES,
} from "@/api/mcp/constants";
import type { McpMode } from "@/api/mcp/constants";
import { DECISION_READER_TOOL_SET } from "@/api/mcp/decision-reader-tools";
import { DOCUMENT_EDIT_TOOL_SET } from "@/api/mcp/document-edit-tools";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { FEEDBACK_TOOL_SET } from "@/api/mcp/feedback-tools";
import {
  AGENT_RUN_SURFACE,
  isAgentRunSession,
  isToolServed,
  type McpToolAudience,
  type McpToolSession,
} from "@/api/mcp/gateway/mode-policy";
import { KNOWLEDGE_TOOL_SET } from "@/api/mcp/knowledge-tools";
import { LEGAL_RESOLVE_TOOL_SET } from "@/api/mcp/legal-resolve-tools";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import { LIBRARY_TOOL_SET } from "@/api/mcp/library-tools";
import { MATTER_TOOL_SET } from "@/api/mcp/matter-tools";
import { MEMORY_TOOL_SET } from "@/api/mcp/memory-tools";
import { READER_ANNOTATION_TOOL_SET } from "@/api/mcp/reader-annotation-tools";
import { RESEARCH_ADMIN_TOOL_SET } from "@/api/mcp/research-admin-tools";
import { SITE_NOTES_TOOL_SET } from "@/api/mcp/site-notes-tools";
import { SOFT_LAW_TOOL_SET } from "@/api/mcp/soft-law-tools";
import { MCP_STATIC_TOOL_NAMES } from "@/api/mcp/static-tool-names";
import type { McpToolName } from "@/api/mcp/static-tool-names";
import { STELLA_TOOL_SET } from "@/api/mcp/stella-tools";
import { TEMPLATE_TOOL_SET } from "@/api/mcp/template-tools";
import {
  scopeProseToSurface,
  type ToolVocabulary,
} from "@/api/mcp/tool-mentions";
import type {
  McpToolDefinition,
  McpToolHandler,
  McpToolSet,
  RuntimeMcpToolOutputContract,
  ToolScope,
} from "@/api/mcp/tool-types";
import {
  isMcpToolVisibleTo,
  type McpToolVisibleTo,
} from "@/api/mcp/tool-visibility";
import { VERIFY_QUOTE_TOOL_SET } from "@/api/mcp/verify-quote-tools";
import { WEB_HANDOFF_TOOL_SET } from "@/api/mcp/web-handoff-links";
import { advertisedMcpOutputSchema } from "@/api/mcp/write-result-omission";
import type { PublicCorpusClass } from "@/api/public-corpus-policy";

export { MCP_STATIC_TOOL_NAMES };

type DefaultMcpToolSets = readonly [
  typeof COMPAT_TOOL_SET,
  typeof STELLA_TOOL_SET,
  typeof VERIFY_QUOTE_TOOL_SET,
  typeof DECISION_READER_TOOL_SET,
  typeof CASE_LAW_COURT_CATALOG_TOOL_SET,
  typeof LEGISLATION_TOOL_SET,
  typeof SOFT_LAW_TOOL_SET,
  typeof LEGAL_RESOLVE_TOOL_SET,
  typeof TEMPLATE_TOOL_SET,
  typeof DOCUMENT_TOOL_SET,
  typeof MATTER_TOOL_SET,
  typeof KNOWLEDGE_TOOL_SET,
  typeof READER_ANNOTATION_TOOL_SET,
  typeof SITE_NOTES_TOOL_SET,
  typeof MEMORY_TOOL_SET,
  typeof DOCUMENT_EDIT_TOOL_SET,
  typeof LIBRARY_TOOL_SET,
  typeof BILLING_TOOL_SET,
  typeof RESEARCH_ADMIN_TOOL_SET,
  typeof FEEDBACK_TOOL_SET,
  typeof CAPABILITY_TOOL_SET,
  typeof WEB_HANDOFF_TOOL_SET,
];

export const DEFAULT_MCP_TOOL_SETS: DefaultMcpToolSets = [
  COMPAT_TOOL_SET,
  STELLA_TOOL_SET,
  VERIFY_QUOTE_TOOL_SET,
  DECISION_READER_TOOL_SET,
  CASE_LAW_COURT_CATALOG_TOOL_SET,
  LEGISLATION_TOOL_SET,
  SOFT_LAW_TOOL_SET,
  LEGAL_RESOLVE_TOOL_SET,
  TEMPLATE_TOOL_SET,
  DOCUMENT_TOOL_SET,
  MATTER_TOOL_SET,
  KNOWLEDGE_TOOL_SET,
  READER_ANNOTATION_TOOL_SET,
  SITE_NOTES_TOOL_SET,
  MEMORY_TOOL_SET,
  DOCUMENT_EDIT_TOOL_SET,
  LIBRARY_TOOL_SET,
  BILLING_TOOL_SET,
  RESEARCH_ADMIN_TOOL_SET,
  FEEDBACK_TOOL_SET,
  CAPABILITY_TOOL_SET,
  WEB_HANDOFF_TOOL_SET,
];

// Keep this schema-sensitive projection as a literal tuple: flattening the
// heterogeneous sets with Array.flatMap widens their definition types and
// destroys the exact tool-name union used throughout chat. The bidirectional
// compile check below makes the explicit projection unable to drift from the
// canonical tool-set registry.
type RegisteredMcpToolDefinition =
  (typeof DEFAULT_MCP_TOOL_SETS)[number]["definitions"][number];

/**
 * What the named tool accepts, read from the input schema it advertises. Every
 * registered tool declares that schema, so a tool without one takes nothing
 * rather than an open record.
 */
export type RegisteredMcpToolInput<TName extends RegisteredMcpToolName> =
  Extract<RegisteredMcpToolDefinition, { readonly name: TName }> extends {
    readonly inputSchemaSource: {
      readonly advertisedSchema: infer TSchema extends v.GenericSchema;
    };
  }
    ? v.InferInput<TSchema>
    : never;

export const DEFAULT_MCP_TOOL_DEFINITIONS: readonly RegisteredMcpToolDefinition[] =
  [
    ...COMPAT_TOOL_SET.definitions,
    ...STELLA_TOOL_SET.definitions,
    ...VERIFY_QUOTE_TOOL_SET.definitions,
    ...DECISION_READER_TOOL_SET.definitions,
    ...CASE_LAW_COURT_CATALOG_TOOL_SET.definitions,
    ...LEGISLATION_TOOL_SET.definitions,
    ...SOFT_LAW_TOOL_SET.definitions,
    ...LEGAL_RESOLVE_TOOL_SET.definitions,
    ...TEMPLATE_TOOL_SET.definitions,
    ...DOCUMENT_TOOL_SET.definitions,
    ...MATTER_TOOL_SET.definitions,
    ...KNOWLEDGE_TOOL_SET.definitions,
    ...READER_ANNOTATION_TOOL_SET.definitions,
    ...SITE_NOTES_TOOL_SET.definitions,
    ...MEMORY_TOOL_SET.definitions,
    ...DOCUMENT_EDIT_TOOL_SET.definitions,
    ...LIBRARY_TOOL_SET.definitions,
    ...BILLING_TOOL_SET.definitions,
    ...RESEARCH_ADMIN_TOOL_SET.definitions,
    ...FEEDBACK_TOOL_SET.definitions,
    ...CAPABILITY_TOOL_SET.definitions,
    ...WEB_HANDOFF_TOOL_SET.definitions,
  ];

type ModelVisibleMcpToolDefinition = McpToolVisibleTo<
  (typeof DEFAULT_MCP_TOOL_DEFINITIONS)[number],
  "model"
>;

/** Static definitions visible to the model; app-only tools cannot enter chat registries. */
export const MODEL_VISIBLE_MCP_TOOL_DEFINITIONS =
  DEFAULT_MCP_TOOL_DEFINITIONS.filter(
    (tool): tool is ModelVisibleMcpToolDefinition =>
      isMcpToolVisibleTo(tool, "model"),
  );

const isPurposeBuiltMcpTool = ({
  agentRunSurface,
  name,
  scope,
}: McpToolDefinition): boolean =>
  MCP_DEFAULT_RESOURCE_SCOPES.some((candidate) => candidate === scope) &&
  // Served there to an agent run alone (`isToolServed`).
  agentRunSurface === undefined &&
  // Chat and advanced clients can poll individual runs. The default
  // audience keeps the existing matter-wide playbook operation.
  name !== "run_document_review" &&
  name !== "read_document_review" &&
  name !== "list_capabilities" &&
  name !== "describe_capability" &&
  name !== MCP_CAPABILITY_EXECUTORS.read &&
  name !== MCP_CAPABILITY_EXECUTORS.write;

export type AnonymizingMcpToolName = Extract<
  (typeof DEFAULT_MCP_TOOL_SETS)[number]["definitions"][number],
  { anonymized: { exposure: "anonymize" } }
>["name"];

/** A tool name the default registry serves. */
export type RegisteredMcpToolName =
  (typeof DEFAULT_MCP_TOOL_SETS)[number]["definitions"][number]["name"];
type MissingMcpToolName = Exclude<McpToolName, RegisteredMcpToolName>;
type ExtraMcpToolName = Exclude<RegisteredMcpToolName, McpToolName>;

true satisfies [MissingMcpToolName, ExtraMcpToolName] extends [never, never]
  ? true
  : never;

type ValibotInputToolName = Extract<
  (typeof DEFAULT_MCP_TOOL_SETS)[number]["definitions"][number],
  { inputSchemaSource: unknown }
>["name"];
type LegacyManualInputToolName = Exclude<
  RegisteredMcpToolName,
  ValibotInputToolName
>;

// Every native tool must use defineValibotMcpTool, so no hand-written input schema mirrors a validator.
true satisfies [LegacyManualInputToolName] extends [never] ? true : never;

/**
 * Every advertised tool name, the law audience's own `search`/`fetch`
 * included. Named from the sets directly: `ALL_MCP_TOOL_DEFINITIONS` is
 * declared below the projections that read this.
 */
export const REGISTERED_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...MCP_STATIC_TOOL_NAMES,
  ...LAW_COMPAT_TOOL_SET.definitions.map(({ name }) => name),
]);

/**
 * One JSON Schema entry with every `description` string beneath it scoped.
 * Returns the same value when nothing changed, so an untouched schema keeps
 * its identity.
 */
const scopeSchemaEntry = (
  key: string,
  value: unknown,
  vocabulary: ToolVocabulary,
): unknown => {
  if (key === "description" && typeof value === "string") {
    return scopeProseToSurface(value, vocabulary) ?? "";
  }
  if (Array.isArray(value)) {
    const next = value.map((item, index) =>
      scopeSchemaEntry(String(index), item, vocabulary),
    );
    return next.every((item, index) => item === value[index]) ? value : next;
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  let changed = false;
  const next = new Map<string, unknown>();
  for (const [childKey, child] of Object.entries(value)) {
    const scoped = scopeSchemaEntry(childKey, child, vocabulary);
    changed ||= scoped !== child;
    next.set(childKey, scoped);
  }
  return changed ? Object.fromEntries(next) : value;
};

/**
 * One audience's projection with every sentence of its tool descriptions
 * (top-level and input-schema) that names a tool the audience does not list
 * dropped. Descriptions are shared across audiences and written one step per
 * sentence, so a step that needs a tool this audience cannot call falls away
 * on its own rather than each audience keeping a hand-edited copy. The same
 * rule scopes error hints at the dispatch boundary
 * (`surface-tool-mentions.ts`), and `surface-tool-mentions.test.ts` holds
 * every served text to it.
 */
const scopeDefinitionsToSurface = (
  definitions: readonly McpToolDefinition[],
): McpToolDefinition[] => {
  const vocabulary: ToolVocabulary = {
    registered: REGISTERED_MCP_TOOL_NAMES,
    listed: new Set(definitions.map(({ name }) => name)),
  };
  return definitions.map((tool) => {
    const description =
      scopeProseToSurface(tool.description, vocabulary) ?? tool.description;
    let inputSchemaChanged = false;
    const schemaUpdates = new Map<string, unknown>();
    for (const [key, value] of Object.entries(tool.inputSchema)) {
      const scoped = scopeSchemaEntry(key, value, vocabulary);
      if (scoped !== value) {
        inputSchemaChanged = true;
        schemaUpdates.set(key, scoped);
      }
    }
    const inputSchema: McpToolDefinition["inputSchema"] = inputSchemaChanged
      ? { ...tool.inputSchema, ...Object.fromEntries(schemaUpdates) }
      : tool.inputSchema;
    return description === tool.description && !inputSchemaChanged
      ? tool
      : { ...tool, description, inputSchema };
  });
};

/**
 * Default -> anonymized scope remap. A tool available in anonymized mode keeps
 * its schema and (usually) description but is advertised under the paired
 * `stella:*_anonymized` scope so anonymized-mode tokens cannot reach the
 * default surface and vice versa.
 */
const isMcpDefaultResourceScope = (
  scope: ToolScope,
): scope is McpDefaultResourceScope =>
  MCP_DEFAULT_RESOURCE_SCOPES.some((candidate) => candidate === scope);

const toAnonymizedScope = (toolName: string, scope: ToolScope): ToolScope => {
  if (!isMcpDefaultResourceScope(scope)) {
    return unreachable(
      `Tool ${toolName} is exposed in anonymized mode but scope ${scope} is not a default resource scope`,
    );
  }

  return (
    MCP_ANONYMIZED_SCOPE_BY_DEFAULT_SCOPE[scope] ??
    unreachable(
      `Tool ${toolName} is exposed in anonymized mode but scope ${scope} has no anonymized pairing`,
    )
  );
};

const toAnonymizedProjection = (
  tool: McpToolDefinition,
): McpToolDefinition | null => {
  if (tool.anonymized.exposure === "excluded") {
    return null;
  }

  const anonymizedScope = toAnonymizedScope(tool.name, tool.scope);
  const additionalScopes = tool.additionalScopes?.map((scope) =>
    toAnonymizedScope(tool.name, scope),
  );

  const description =
    tool.anonymized.exposure === "anonymize" &&
    tool.anonymized.description !== undefined
      ? tool.anonymized.description
      : tool.description;

  return {
    ...tool,
    ...(additionalScopes === undefined ? {} : { additionalScopes }),
    description,
    scope: anonymizedScope,
  };
};

export const ANONYMIZED_MCP_TOOL_DEFINITIONS = scopeDefinitionsToSurface(
  DEFAULT_MCP_TOOL_DEFINITIONS.flatMap((tool) => {
    const projected = toAnonymizedProjection(tool);
    return projected === null ? [] : [projected];
  }),
) satisfies readonly McpToolDefinition[];

const writeCapabilityDefinition = CAPABILITY_TOOL_SET.definitions.find(
  ({ name }) => name === MCP_CAPABILITY_EXECUTORS.write,
);
if (writeCapabilityDefinition === undefined) {
  unreachable(
    `The documents MCP surface requires ${MCP_CAPABILITY_EXECUTORS.write}`,
  );
}
const DOCUMENT_MCP_TOOL_DEFINITION_SET: ReadonlySet<McpToolDefinition> =
  new Set(DOCUMENT_TOOL_SET.definitions);

/** Projection from the canonical registry; no host-specific tool copies. */
export const DOCUMENTS_MCP_TOOL_DEFINITIONS = scopeDefinitionsToSurface(
  DEFAULT_MCP_TOOL_DEFINITIONS.filter(
    (tool) =>
      DOCUMENT_MCP_TOOL_DEFINITION_SET.has(tool) ||
      // The upload MCP App drives the canonical presign/PUT/finalize pipeline
      // through this existing capability seam. tools.ts applies a mode-specific
      // capability allowlist, so guessed non-upload capability IDs fail closed.
      tool === writeCapabilityDefinition,
  ),
) satisfies readonly McpToolDefinition[];

/**
 * The tool sets only the law audience serves.
 *
 * The OpenAI-compatible pair is on this surface under the same wire names it
 * carries on the default one, and a handler never sees the request mode, so
 * the law audience's `search`/`fetch` are different definitions bound to
 * different handlers rather than the default pair with a branch inside it.
 * They cannot join `DEFAULT_MCP_TOOL_SETS`, whose names are unique.
 */
const LAW_ONLY_MCP_TOOL_SETS = [
  LAW_COMPAT_TOOL_SET,
] as const satisfies readonly McpToolSet<readonly McpToolDefinition[]>[];

const LAW_ONLY_MCP_TOOL_DEFINITIONS = [
  ...LAW_COMPAT_TOOL_SET.definitions,
] as const satisfies readonly McpToolDefinition[];

const LAW_ONLY_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(
  LAW_ONLY_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
);

/**
 * Every advertised tool definition, both audiences' copies of a shared wire
 * name included. Registry-wide guards (id formats, null tolerance, string
 * constraints) walk this rather than the default registry, so a tool that only
 * the law audience serves is held to the same contract rules.
 */
export const ALL_MCP_TOOL_DEFINITIONS = [
  ...DEFAULT_MCP_TOOL_DEFINITIONS,
  ...LAW_ONLY_MCP_TOOL_DEFINITIONS,
] as const satisfies readonly McpToolDefinition[];

/**
 * Every tool backed by the shared public legal corpus: the deployment gate and
 * the passthrough egress policy together are what "carries no tenant data"
 * means structurally. The law audience is built from this union, so a new
 * gated corpus tool cannot land without a disposition below.
 */
type PublicLawToolName = Extract<
  (typeof ALL_MCP_TOOL_DEFINITIONS)[number],
  { anonymized: { exposure: "passthrough" }; feature: "FEATURE_PUBLIC_LAW" }
>["name"];

/**
 * What each public-law tool is to the law audience. Total over
 * `PublicLawToolName`, so the compiler names a new corpus tool that has no
 * decision here instead of letting it default onto (or off) the surface.
 */
export const LAW_MCP_TOOL_DISPOSITION = {
  search: "corpus",
  fetch: "corpus",
  search_case_law: "corpus",
  preview_case_law_results: "corpus",
  resolve_case_law_decision: "corpus",
  resolve_law_citation: "corpus",
  case_law_coverage: "corpus",
  read_case_law_decision: "corpus",
  verify_quote: "corpus",
  open_case_law_decision: "corpus",
  read_case_law_decision_blocks: "corpus",
  preview_cited_provision: "corpus",
  list_case_law_courts: "corpus",
  read_case_law_citations: "corpus",
  search_legislation: "corpus",
  read_statute: "corpus",
  read_statute_provisions: "corpus",
  read_provision_history: "corpus",
  search_guidance: "corpus",
  read_guidance: "corpus",
  // Excluded deliberately: this one queries a live upstream publisher rather
  // than the stella corpus, so its availability, latency and coverage are not
  // properties of this surface. An agent told "these tools are the corpus"
  // would read an upstream outage as the corpus being down.
  search_boe_legislation: "upstream_connector",
} as const satisfies Record<PublicLawToolName, "corpus" | "upstream_connector">;

type CorpusMcpToolName = {
  [
    Name in keyof typeof LAW_MCP_TOOL_DISPOSITION
  ]: (typeof LAW_MCP_TOOL_DISPOSITION)[Name] extends "corpus" ? Name : never;
}[keyof typeof LAW_MCP_TOOL_DISPOSITION];

type CorpusReadingAnnotationToolName = Extract<
  (typeof ALL_MCP_TOOL_DEFINITIONS)[number]["name"],
  "create_reader_annotation" | "list_reader_annotations"
>;

/** Corpus tools and the annotation tools that read their public document target. */
export const MCP_PUBLIC_CORPUS_CLASS = {
  search: "search",
  fetch: "browse",
  search_case_law: "search",
  preview_case_law_results: "browse",
  resolve_case_law_decision: "browse",
  resolve_law_citation: "browse",
  case_law_coverage: "browse",
  read_case_law_decision: "browse",
  verify_quote: "browse",
  open_case_law_decision: "browse",
  read_case_law_decision_blocks: "browse",
  preview_cited_provision: "browse",
  list_case_law_courts: "browse",
  read_case_law_citations: "browse",
  search_legislation: "search",
  read_statute: "browse",
  read_statute_provisions: "browse",
  read_provision_history: "browse",
  search_guidance: "search",
  read_guidance: "browse",
  create_reader_annotation: "browse",
  list_reader_annotations: "browse",
} as const satisfies Record<
  CorpusMcpToolName | CorpusReadingAnnotationToolName,
  PublicCorpusClass
>;

type MissingLawMcpToolDisposition = Exclude<
  PublicLawToolName,
  keyof typeof LAW_MCP_TOOL_DISPOSITION
>;
true satisfies MissingLawMcpToolDisposition extends never ? true : never;

const LAW_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(
  Object.entries(LAW_MCP_TOOL_DISPOSITION)
    .filter(([, disposition]) => disposition === "corpus")
    .map(([name]) => name),
);

/**
 * The law audience's own OpenAI-compatible pair first, then the named corpus
 * tools projected from the canonical registry in registry order. No scope
 * remap: every tool here already reads under `stella:search`/`stella:read`.
 */
export const LAW_MCP_TOOL_DEFINITIONS = scopeDefinitionsToSurface([
  ...LAW_ONLY_MCP_TOOL_DEFINITIONS,
  ...DEFAULT_MCP_TOOL_DEFINITIONS.filter(
    (tool) =>
      LAW_MCP_TOOL_NAMES.has(tool.name) &&
      !LAW_ONLY_MCP_TOOL_NAMES.has(tool.name),
  ),
]) satisfies readonly McpToolDefinition[];

/** A tool whose every call the member approves is offered only where stella asks them. */
const isOfferedToOutsideClients = ({
  memberApproval,
}: McpToolDefinition): boolean => memberApproval === undefined;

/** The default surface as one session is served it. */
const defaultSurfaceDefinitions = (
  session: McpToolSession,
): readonly McpToolDefinition[] =>
  scopeDefinitionsToSurface(
    DEFAULT_MCP_TOOL_DEFINITIONS.filter((tool: McpToolDefinition) =>
      isToolServed(
        {
          listed:
            isPurposeBuiltMcpTool(tool) && isOfferedToOutsideClients(tool),
          agentRunSurface: tool.agentRunSurface,
        },
        { mode: "default", session },
      ),
    ),
  );

/**
 * The advertised tool list per audience, in wire order. Total over `McpMode`:
 * a new audience states its projection here rather than inheriting another
 * one's by falling through a conditional.
 */
const MCP_TOOL_DEFINITIONS_BY_MODE: Readonly<
  Record<McpMode, readonly McpToolDefinition[]>
> = {
  advanced: DEFAULT_MCP_TOOL_DEFINITIONS.filter(isOfferedToOutsideClients),
  default: defaultSurfaceDefinitions({}),
  anonymized: ANONYMIZED_MCP_TOOL_DEFINITIONS,
  documents: DOCUMENTS_MCP_TOOL_DEFINITIONS,
  law: LAW_MCP_TOOL_DEFINITIONS,
};

/** What an agent run is served: its surface also lists the run's own tools. */
const AGENT_RUN_MCP_TOOL_DEFINITIONS_BY_MODE: typeof MCP_TOOL_DEFINITIONS_BY_MODE =
  {
    ...MCP_TOOL_DEFINITIONS_BY_MODE,
    [AGENT_RUN_SURFACE]: defaultSurfaceDefinitions({
      sessionCredentialType: "agent_run",
    }),
  };

const toToolDefinitionMap = (definitions: readonly McpToolDefinition[]) =>
  new Map<string, McpToolDefinition>(
    definitions.map((tool) => [tool.name, tool]),
  );

/** Every registered tool, whichever surface lists it. */
const REGISTERED_MCP_TOOL_DEFINITION_MAP = toToolDefinitionMap(
  DEFAULT_MCP_TOOL_DEFINITIONS,
);

const MCP_TOOL_DEFINITION_MAPS: Readonly<
  Record<McpMode, ReadonlyMap<string, McpToolDefinition>>
> = {
  advanced: toToolDefinitionMap(MCP_TOOL_DEFINITIONS_BY_MODE.advanced),
  default: toToolDefinitionMap(MCP_TOOL_DEFINITIONS_BY_MODE.default),
  anonymized: toToolDefinitionMap(MCP_TOOL_DEFINITIONS_BY_MODE.anonymized),
  documents: toToolDefinitionMap(MCP_TOOL_DEFINITIONS_BY_MODE.documents),
  law: toToolDefinitionMap(MCP_TOOL_DEFINITIONS_BY_MODE.law),
};

const AGENT_RUN_MCP_TOOL_DEFINITION_MAPS: typeof MCP_TOOL_DEFINITION_MAPS = {
  ...MCP_TOOL_DEFINITION_MAPS,
  [AGENT_RUN_SURFACE]: toToolDefinitionMap(
    AGENT_RUN_MCP_TOOL_DEFINITIONS_BY_MODE[AGENT_RUN_SURFACE],
  ),
};

/**
 * Each tool's runtime contract, with the schema it advertises: a write tool's
 * also accepts the omitted result the transport answers when the action ran
 * but its result exceeds the response byte limit. `outputSchemaSource` stays
 * the handler's own contract, which the omission never passes through.
 */
const toOutputContractMap = (
  toolSets: readonly McpToolSet<readonly McpToolDefinition[]>[],
) =>
  new Map<string, RuntimeMcpToolOutputContract>(
    toolSets.flatMap((toolSet) =>
      toolSet.definitions.map((definition) => {
        const contract: RuntimeMcpToolOutputContract | undefined =
          toolSet.outputs[definition.name];
        if (contract === undefined) {
          return panic(
            `Static MCP tool is missing its output contract: ${definition.name}`,
          );
        }
        return [
          definition.name,
          {
            ...contract,
            outputSchema: advertisedMcpOutputSchema({
              contract,
              access: definition.access,
            }),
          },
        ] as const;
      }),
    ),
  );

const toHandlerMap = (
  toolSets: readonly McpToolSet<readonly McpToolDefinition[]>[],
) =>
  new Map<string, McpToolHandler>(
    toolSets.flatMap((toolSet) => Object.entries(toolSet.handlers)),
  );

/**
 * Handlers and output contracts resolve per audience, not per name alone: two
 * audiences advertise a `search` and a `fetch`, and they are different tools
 * with different contracts. The law audience's own sets are looked up first
 * and the shared registry answers for everything else, so a name it does not
 * override keeps exactly one implementation.
 */
const MCP_TOOL_OUTPUT_CONTRACTS = {
  default: toOutputContractMap(DEFAULT_MCP_TOOL_SETS),
  law: toOutputContractMap(LAW_ONLY_MCP_TOOL_SETS),
} as const;

const MCP_TOOL_HANDLERS = {
  default: toHandlerMap(DEFAULT_MCP_TOOL_SETS),
  law: toHandlerMap(LAW_ONLY_MCP_TOOL_SETS),
} as const;

declare const UNCHECKED_MCP_TOOL_NAME: unique symbol;

/**
 * A tool name the types do not hold to a registered tool's input: a name that
 * arrives at run time (the MCP transport), or one a test or eval takes through
 * `uncheckedMcpToolName` with a reason. The tool's schema checks the call when
 * it runs. Only `resolveMcpToolName` and that helper make one.
 */
export type UncheckedMcpToolName = string & {
  readonly [UNCHECKED_MCP_TOOL_NAME]: "unchecked";
};

const isRegisteredMcpToolName = (name: string): name is RegisteredMcpToolName =>
  REGISTERED_MCP_TOOL_DEFINITION_MAP.has(name);

/** Marks a name as passed on unchecked; the brand is type-only. */
const markUncheckedMcpToolName: (
  name: string,
) => asserts name is UncheckedMcpToolName = () => undefined;

/**
 * A name read at run time, as a name `handleMcpToolCall` takes. It returns
 * the same string: a name in the default registry keeps its registered
 * type, and any other (a skill, a relayed tool, a law-only or unknown name)
 * is passed on unchecked, so dispatch answers it exactly as before.
 */
export const resolveMcpToolName = (
  name: string,
): RegisteredMcpToolName | UncheckedMcpToolName => {
  if (isRegisteredMcpToolName(name)) {
    return name;
  }
  markUncheckedMcpToolName(name);
  return name;
};

/** One static tool as this session is served it; absent when it is not. */
export const getServedMcpToolDefinition = (
  toolName: string,
  { mode, session }: McpToolAudience,
): McpToolDefinition | undefined =>
  (isAgentRunSession(session)
    ? AGENT_RUN_MCP_TOOL_DEFINITION_MAPS
    : MCP_TOOL_DEFINITION_MAPS)[mode].get(toolName);

/** Every static tool this session is served, before scopes and features. */
export const listServedMcpToolDefinitions = ({
  mode,
  session,
}: McpToolAudience): readonly McpToolDefinition[] =>
  (isAgentRunSession(session)
    ? AGENT_RUN_MCP_TOOL_DEFINITIONS_BY_MODE
    : MCP_TOOL_DEFINITIONS_BY_MODE)[mode];

/**
 * The published surface, for callers with no session (generators, budgets,
 * connect-time text). A request resolves its tools with
 * `getServedMcpToolDefinition`.
 */
export const getStaticMcpToolDefinition = (
  toolName: string,
  mode: McpMode = "default",
) => getServedMcpToolDefinition(toolName, { mode, session: {} });

/**
 * Chat chooses its tools through its own projection and permission checks.
 * Its own `suggest_changes`, run by the page, is not this server's tool of the
 * same name, so nothing of that one applies to it.
 */
export const getChatRegistryToolDefinition = (name: string) =>
  name === SUGGEST_CHANGES_TOOL_NAME
    ? undefined
    : REGISTERED_MCP_TOOL_DEFINITION_MAP.get(name);

export const getStaticMcpToolOutputContract = (
  toolName: string,
  mode: McpMode = "default",
) =>
  (mode === "law" ? MCP_TOOL_OUTPUT_CONTRACTS.law.get(toolName) : undefined) ??
  MCP_TOOL_OUTPUT_CONTRACTS.default.get(toolName);

export const getStaticMcpToolHandler = (
  toolName: string,
  mode: McpMode = "default",
) =>
  (mode === "law" ? MCP_TOOL_HANDLERS.law.get(toolName) : undefined) ??
  MCP_TOOL_HANDLERS.default.get(toolName);

export const listStaticMcpToolDefinitions = (
  mode: McpMode = "default",
): readonly McpToolDefinition[] =>
  listServedMcpToolDefinitions({ mode, session: {} });
