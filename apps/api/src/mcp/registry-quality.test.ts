import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { MCP_CHAT_TOOL_GRANT_POLICIES } from "@stll/api-contract";
import { DOCX_REVIEW_OPERATIONS_KEY } from "@stll/api-contract/chat-docx-suggestions";
import {
  CHAT_TOOL_GRANT_POLICY_KIND,
  getChatToolGrantPolicy,
} from "@stll/api-contract/chat-tool-grants";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import {
  MCP_TOOL_NAME_MAX_LENGTH,
  MCP_TOOL_NAME_PATTERN,
} from "@stll/api-contract/mcp-tool-name";
import type { PermissionInput } from "@stll/permissions";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { WRITE_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { SKILL_SLUG_MAX_LENGTH } from "@/api/handlers/skills/slug";
import { ACCOUNT_ACCESS } from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { CASE_LAW_COVERAGE_PROJECTION } from "@/api/lib/chat/projections";
import {
  collisionSafeToolName,
  DYNAMIC_TOOL_NAMESPACES,
  dynamicToolNamespaceOf,
  dynamicToolNamespacePrefix,
  EMITTED_TOOL_NAME_MAX_LENGTH,
  namespaceMcpToolName,
  namespaceSkillToolName,
} from "@/api/lib/mcp-upstream/namespace";
import { MCP_MODES } from "@/api/mcp/constants";
import { withDeprecatedOutputAliasSchema } from "@/api/mcp/deprecated-aliases";
import {
  DYNAMIC_TOOL_FAMILY_POLICIES,
  getDynamicMcpToolOutputContract,
} from "@/api/mcp/gateway/dynamic-tool-policy";
import { toMcpTools } from "@/api/mcp/gateway/list-tools";
import { AGENT_RUN_SURFACE } from "@/api/mcp/gateway/mode-policy";
import { MCP_CASING_RULE, MCP_INSTRUCTIONS } from "@/api/mcp/instructions";
import {
  ANONYMIZED_MCP_TOOL_DEFINITIONS,
  DEFAULT_MCP_TOOL_DEFINITIONS,
  DEFAULT_MCP_TOOL_SETS,
  getServedMcpToolDefinition,
  getStaticMcpToolDefinition,
  getStaticMcpToolOutputContract,
  listStaticMcpToolDefinitions,
} from "@/api/mcp/static-tool-definitions";
import type {
  McpToolDefinition,
  RuntimeMcpToolOutputContract,
} from "@/api/mcp/tool-types";
import { isMcpToolVisibleTo } from "@/api/mcp/tool-visibility";
import { handleMcpToolCall } from "@/api/mcp/tools";
import {
  defineMcpToolOutput,
  deriveUncompactedMcpOutputSchema,
} from "@/api/mcp/valibot-tool-definition";
import { advertisedMcpOutputSchema } from "@/api/mcp/write-result-omission";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { selectableOperations } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";
import {
  compileWireSchema,
  createWireSchemaValidator,
  schemaComparisonArbitrary,
} from "@/api/tests/helpers/wire-json-schema";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

import {
  baselineAudiences,
  diffMcpSurfaceBaseline,
  formatSurfaceDrifts,
  measureMcpSurfaces,
  readMcpSurfaceBaseline,
} from "../../scripts/mcp-surface-baseline";

/**
 * Deterministic registry-quality suite (plan 046, goal c). Everything here is
 * a pure function of the static tool definitions: no model in the loop, no
 * network, no tokenizer.
 *
 * Surface sizes (tool count and every advertised part, per audience) are held
 * by the committed `apps/api/mcp-surface-baseline.json`, measured by
 * `scripts/mcp-surface-baseline.ts`: it stores one row per tool and audience,
 * the totals are derived from the rows, and a change that moves a total past
 * its tolerance rewrites that file, so the pull request argues for the diff.
 * The per-tool ceilings below are fixed limits, not measurements.
 */

// Every audience, read from the canonical registry. Each is serialized with
// its own mode wherever a wire tool is built: output contracts resolve per
// audience, so a default-mode serialization measures another audience's
// schemas.
const SURFACES = MCP_MODES.map((mode) => ({
  mode,
  definitions: listStaticMcpToolDefinitions(mode),
}));

const databaseAccessForbidden = scopedDbDouble(() => {
  throw new Error("database must not be reached before tool authorization");
});

const contextWithoutDeclaredPermissions = (): AuthorizedMcpRequestContext =>
  authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    credentialPermissions: { searchHistory: ["read"] },
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: async () => {},
    safeDb: toSafeDbMock(databaseAccessForbidden),
    scopedDb: databaseAccessForbidden,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    userEmail: "standard@example.test",
    userId: toSafeId<"user">("user_1"),
  });

const toolResultErrorCode = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
) => {
  const content = result.content.at(0);
  if (content?.type !== "text") {
    return undefined;
  }
  const parsed: unknown = JSON.parse(content.text);
  if (typeof parsed !== "object" || parsed === null || !("error" in parsed)) {
    return undefined;
  }
  const { error } = parsed;
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
};

test.each(["default", "advanced"] as const)(
  "%s refuses every declared tool permission before database access",
  async (mode) => {
    for (const definition of listStaticMcpToolDefinitions(mode)) {
      if (
        definition.permissions.type === "open-read" ||
        definition.permissions.type === "delegated"
      ) {
        continue;
      }
      const result = await handleMcpToolCall({
        mode,
        args: {},
        context: contextWithoutDeclaredPermissions(),
        toolName: uncheckedMcpToolName(
          definition.name,
          "sends {} to each tool, refused for its permission before its input is read",
        ),
      });
      expect(toolResultErrorCode(result), definition.name).toBe(
        "permission_denied",
      );
    }
  },
);

test("every read tool permission declaration stays visible in review", () => {
  const census = DEFAULT_MCP_TOOL_DEFINITIONS.filter(
    (definition) => definition.access === "read",
  )
    .map(({ name, permissions }) => ({
      name,
      kind: permissions.type,
      ...(permissions.type === "open-read"
        ? { reason: permissions.reason }
        : {}),
    }))
    .toSorted((left, right) => {
      if (left.name === right.name) {
        return 0;
      }
      return left.name < right.name ? -1 : 1;
    });

  expect(census).toMatchInlineSnapshot(`
    [
      {
        "kind": "open-read",
        "name": "case_law_coverage",
        "reason": "public case-law coverage metadata",
      },
      {
        "kind": "all",
        "name": "check_counterparty",
      },
      {
        "kind": "all",
        "name": "compare_documents_download",
      },
      {
        "kind": "open-read",
        "name": "describe_capability",
        "reason": "reads the static capability catalog metadata",
      },
      {
        "kind": "open-read",
        "name": "fetch",
        "reason": "fetches only public law or caller-accessible matter records",
      },
      {
        "kind": "all",
        "name": "get_usage",
      },
      {
        "kind": "all",
        "name": "list_audit_log",
      },
      {
        "kind": "open-read",
        "name": "list_capabilities",
        "reason": "reads the static capability catalog metadata",
      },
      {
        "kind": "open-read",
        "name": "list_case_law_courts",
        "reason": "public case-law corpus",
      },
      {
        "kind": "all",
        "name": "list_clauses",
      },
      {
        "kind": "all",
        "name": "list_contacts",
      },
      {
        "kind": "all",
        "name": "list_documents",
      },
      {
        "kind": "all",
        "name": "list_invoices",
      },
      {
        "kind": "open-read",
        "name": "list_matters",
        "reason": "reads only matters admitted by the caller scoped database",
      },
      {
        "kind": "all",
        "name": "list_playbooks",
      },
      {
        "kind": "all",
        "name": "list_properties",
      },
      {
        "kind": "all",
        "name": "list_reader_annotations",
      },
      {
        "kind": "all",
        "name": "list_tasks",
      },
      {
        "kind": "all",
        "name": "list_templates",
      },
      {
        "kind": "all",
        "name": "list_time_entries",
      },
      {
        "kind": "all",
        "name": "lookup_business_registry",
      },
      {
        "kind": "all",
        "name": "lookup_court_proceeding",
      },
      {
        "kind": "open-read",
        "name": "open_case_law_decision",
        "reason": "public case-law and legislation corpus",
      },
      {
        "kind": "open-read",
        "name": "prepare_feedback",
        "reason": "builds a feedback preview from caller-supplied data",
      },
      {
        "kind": "open-read",
        "name": "preview_case_law_results",
        "reason": "public case-law corpus",
      },
      {
        "kind": "open-read",
        "name": "preview_cited_provision",
        "reason": "public case-law and legislation corpus",
      },
      {
        "kind": "all",
        "name": "preview_template_conditions",
      },
      {
        "kind": "delegated",
        "name": "read_capability",
      },
      {
        "kind": "open-read",
        "name": "read_case_law_citations",
        "reason": "public case-law corpus",
      },
      {
        "kind": "open-read",
        "name": "read_case_law_decision",
        "reason": "public case-law corpus",
      },
      {
        "kind": "open-read",
        "name": "read_case_law_decision_blocks",
        "reason": "public case-law and legislation corpus",
      },
      {
        "kind": "open-read",
        "name": "read_contact",
        "reason": "reads only contacts in matters admitted by the caller scoped database",
      },
      {
        "kind": "open-read",
        "name": "read_content_across_matters",
        "reason": "reads only documents admitted by the caller scoped database",
      },
      {
        "kind": "all",
        "name": "read_document",
      },
      {
        "kind": "all",
        "name": "read_document_review",
      },
      {
        "kind": "all",
        "name": "read_file_delivery_text",
      },
      {
        "kind": "open-read",
        "name": "read_guidance",
        "reason": "public regulator guidance corpus",
      },
      {
        "kind": "all",
        "name": "read_library_section",
      },
      {
        "kind": "open-read",
        "name": "read_provision_history",
        "reason": "public legislation corpus",
      },
      {
        "kind": "all",
        "name": "read_site_notes",
      },
      {
        "kind": "open-read",
        "name": "read_statute",
        "reason": "public legislation corpus",
      },
      {
        "kind": "open-read",
        "name": "read_statute_provisions",
        "reason": "public legislation corpus",
      },
      {
        "kind": "all",
        "name": "reformat_into_template_download",
      },
      {
        "kind": "open-read",
        "name": "resolve_case_law_decision",
        "reason": "public law corpus",
      },
      {
        "kind": "open-read",
        "name": "resolve_law_citation",
        "reason": "public law corpus",
      },
      {
        "kind": "all",
        "name": "resolve_rate",
      },
      {
        "kind": "open-read",
        "name": "search",
        "reason": "searches only public law and caller-accessible matter records",
      },
      {
        "kind": "open-read",
        "name": "search_across_matters",
        "reason": "searches only matters admitted by the caller search allowlist",
      },
      {
        "kind": "open-read",
        "name": "search_boe_legislation",
        "reason": "public legislation corpus",
      },
      {
        "kind": "open-read",
        "name": "search_case_law",
        "reason": "public case-law corpus",
      },
      {
        "kind": "open-read",
        "name": "search_guidance",
        "reason": "public regulator guidance corpus",
      },
      {
        "kind": "open-read",
        "name": "search_legislation",
        "reason": "public legislation corpus",
      },
      {
        "kind": "all",
        "name": "search_library",
      },
      {
        "kind": "all",
        "name": "search_memory",
      },
      {
        "kind": "open-read",
        "name": "verify_quote",
        "reason": "public case-law corpus",
      },
    ]
  `);
});

// Read tools that a surface defines with a declaration of its own, keyed by
// `<mode>:<name>`. Every other surface read must declare exactly what the
// default registry declares for the same name, so the census above covers it.
const SURFACE_READ_DECLARATIONS: Record<
  string,
  { kind: string; reason?: string }
> = {
  "law:fetch": { kind: "open-read", reason: "public law corpus" },
  "law:search": { kind: "open-read", reason: "public law corpus" },
};

test("every surface's read declarations are covered by the census", () => {
  const declarationOf = (definition: McpToolDefinition) =>
    definition.access === "read"
      ? {
          kind: definition.permissions.type,
          ...(definition.permissions.type === "open-read"
            ? { reason: definition.permissions.reason }
            : {}),
        }
      : undefined;
  const defaultDeclarations = new Map<string, ReturnType<typeof declarationOf>>(
    DEFAULT_MCP_TOOL_DEFINITIONS.map((definition) => [
      definition.name,
      declarationOf(definition),
    ]),
  );
  const uncovered: string[] = [];
  const used = new Set<string>();
  for (const { mode, definitions } of SURFACES) {
    for (const definition of definitions) {
      const declaration = declarationOf(definition);
      if (declaration === undefined) {
        continue;
      }
      const key = `${mode}:${definition.name}`;
      const expected =
        SURFACE_READ_DECLARATIONS[key] ??
        defaultDeclarations.get(definition.name);
      if (SURFACE_READ_DECLARATIONS[key] !== undefined) {
        used.add(key);
      }
      if (!Bun.deepEquals(declaration, expected)) {
        uncovered.push(`${key} ${JSON.stringify(declaration)}`);
      }
    }
  }
  expect(uncovered).toEqual([]);
  expect(Object.keys(SURFACE_READ_DECLARATIONS).toSorted()).toEqual(
    [...used].toSorted(),
  );
});

// A single tool must not consume an unreviewed multi-thousand-token block of
// every tools/list. The largest measured schema is in the surface baseline.
// Raised for a search that can answer "still running": that branch is part of
// the schema, so a client can tell it from an empty result. Raised again by
// the 154 characters search_case_law needs to say which words each hit holds
// (`terms`), how many decisions hold each word, and that unread partial
// matches stopped a page (4473 before, 4627 after). Raised for the resolve
// tools, which state the document status and the recorded window beside the
// published `inForce`: a released output field cannot be removed. Raised again
// for `provisionCandidates`, which lists the provisions one statute citation
// may mean (4778 before, 5069 after). Raised again for the words beside each
// exclusive end of a statute version (5069 before, 5174 after). Raised again for
// `inlineScriptWarning`, which says that a provision read before raised and
// lowered signs were kept may lack them (5174 before, 5214 after).
const OUTPUT_SCHEMA_CHAR_CEILING = 5215;

// An editorial limit on one description; the largest measured one is in the
// surface baseline.
const TOOL_DESCRIPTION_CHAR_CEILING = 810;

// verb_noun style: lowercase words joined by single underscores.
const STATIC_TOOL_NAME_STYLE = /^[a-z]+(?:_[a-z]+)*$/u;

// Display titles: start with an uppercase letter, end without a period or
// whitespace, and contain at least one lowercase letter (sentence case, not
// shouting; the lowercase check lives in the test since a regex cannot say
// "not fully uppercase" readably). Internal punctuation is allowed. The
// 40-char product cap sits under the CLI trust boundary's 64-unit wire cap
// (MAX_TOOL_TITLE_CHARS in packages/cli/src/registry-trust.ts), so every
// title the registry can emit is also one a fetched listing would accept.
const TOOL_TITLE_MAX_CHARS = 40;
const WIRE_TOOL_TITLE_MAX_CHARS = 64;
const TOOL_TITLE_PATTERN = /^[A-Z].*[^.\s]$/u;

const BANNED_DESCRIPTION_PATTERNS = [
  {
    pattern: /https?:\/\/[^\s]*(?:pricing|checkout)/iu,
    reason: "commercial URL",
  },
  { pattern: /\bprefer\b/iu, reason: "preference steering" },
  { pattern: /\balways use\b/iu, reason: "mandatory steering" },
] as const;

const DIAGNOSTIC_RESULT_KEYS = {
  requestId: "transport correlation identifier",
  traceId: "distributed tracing identifier",
  loggingMetadata: "logging-only metadata",
  telemetry: "telemetry-only payload",
} as const;

const annotationReasonIssues = ({
  annotationReasons,
  name,
}: Pick<McpToolDefinition, "annotationReasons" | "name">) =>
  (["destructiveHint", "openWorldHint", "readOnlyHint"] as const).flatMap(
    (hint) =>
      annotationReasons[hint].trim().length === 0 ||
      annotationReasons[hint].includes("\n")
        ? [`${name}.${hint}`]
        : [],
  );

const descriptionPolicyIssues = (description: string) =>
  BANNED_DESCRIPTION_PATTERNS.flatMap(({ pattern, reason }) =>
    pattern.test(description) ? [reason] : [],
  );

const diagnosticResultKeys = (outputSchema: unknown) => {
  const serialized = JSON.stringify(outputSchema);
  return Object.keys(DIAGNOSTIC_RESULT_KEYS).filter((key) =>
    serialized.includes(`"${key}"`),
  );
};

describe("MCP tool-surface baseline", () => {
  const baseline = readMcpSurfaceBaseline();

  test("every audience has exactly one baseline row", () => {
    expect(baselineAudiences(baseline)).toEqual([...MCP_MODES].toSorted());
  });

  test("model measurements exclude every app-only definition", async () => {
    const measured = await measureMcpSurfaces("model");
    for (const { mode, definitions } of SURFACES) {
      const names = Object.entries(measured.tools)
        .filter(([, audiences]) => audiences[mode] !== undefined)
        .map(([name]) => name)
        .toSorted();
      expect(names).toEqual(
        definitions
          .filter((definition) => isMcpToolVisibleTo(definition, "model"))
          .map(({ name }) => name)
          .toSorted(),
      );
    }
  });

  test("every audience matches its committed baseline within tolerance", async () => {
    const current = await measureMcpSurfaces();
    const drifts = diffMcpSurfaceBaseline(current, baseline);
    expect(
      drifts.length === 0 ? "" : formatSurfaceDrifts(drifts, current),
    ).toBe("");
  });
});

describe.each(SURFACES)(
  "MCP registry quality ($mode surface)",
  ({ mode, definitions }) => {
    test("tool surface snapshot (name, scope, description, annotations, inputSchema)", () => {
      // Any change to the advertised surface shows up as a reviewable
      // snapshot diff. Registry order is the advertised wire order, so
      // reorders are surface changes too.
      expect(serializeToolSurface(definitions)).toMatchSnapshot();
    });

    test("output schema digest snapshot", () => {
      // The surface snapshot leaves output schemas out for size; a digest per
      // tool still makes any change to one a reviewable line.
      expect(
        Object.fromEntries(
          toMcpTools(definitions, { mode }).map((tool) => [
            tool.name,
            outputSchemaDigest(tool.outputSchema),
          ]),
        ),
      ).toMatchSnapshot();
    });

    test("every wire tool carries a display title and explicit safety hints", () => {
      for (const tool of toMcpTools(definitions, { mode })) {
        expect(
          tool.title,
          `Tool ${tool.name} must advertise a title`,
        ).toBeDefined();
        expect(
          tool.title?.trim().length,
          `Tool ${tool.name} title is empty`,
        ).toBeGreaterThan(0);
        expect(
          tool.title?.length,
          `Tool ${tool.name} title exceeds the wire limit`,
        ).toBeLessThanOrEqual(WIRE_TOOL_TITLE_MAX_CHARS);
        for (const hint of [
          "readOnlyHint",
          "destructiveHint",
          "openWorldHint",
        ] as const) {
          expect(
            typeof tool.annotations?.[hint],
            `Tool ${tool.name} must advertise annotations.${hint}`,
          ).toBe("boolean");
        }
      }
    });

    test("every tool explains each safety hint", () => {
      for (const tool of definitions) {
        expect(Object.keys(tool.annotationReasons).toSorted()).toEqual([
          "destructiveHint",
          "openWorldHint",
          "readOnlyHint",
        ]);
        expect(annotationReasonIssues(tool)).toEqual([]);
      }
    });

    test("tool descriptions contain no commercial or steering language", () => {
      for (const tool of definitions) {
        expect(descriptionPolicyIssues(tool.description), tool.name).toEqual(
          [],
        );
      }
    });

    test("result projections exclude diagnostic metadata and redundant reader URLs", () => {
      for (const tool of definitions) {
        const contract = getStaticMcpToolOutputContract(tool.name, mode);
        if (contract === undefined) {
          panic(`Missing output contract for ${tool.name}`);
        }
        expect(JSON.stringify(contract.outputSchema), tool.name).not.toContain(
          '"appUrl"',
        );
        expect(diagnosticResultKeys(contract.outputSchema), tool.name).toEqual(
          [],
        );
      }
    });

    test("every output schema fits the per-tool budget", () => {
      for (const tool of toMcpTools(definitions, { mode })) {
        const chars = JSON.stringify(tool.outputSchema).length;
        expect(
          chars,
          `Tool ${tool.name} output schema is ${chars} chars`,
        ).toBeLessThanOrEqual(OUTPUT_SCHEMA_CHAR_CEILING);
      }
    });

    test("every tool description fits the per-tool character budget", () => {
      for (const tool of definitions) {
        expect(
          tool.description.length,
          `Tool ${tool.name} description is ${tool.description.length} chars`,
        ).toBeLessThanOrEqual(TOOL_DESCRIPTION_CHAR_CEILING);
      }
    });

    test("tool names follow verb_noun naming", () => {
      for (const tool of definitions) {
        expect(tool.name).toMatch(STATIC_TOOL_NAME_STYLE);
      }
    });

    test("tool titles are unique, sentence-case display names", () => {
      const seen = new Map<string, string>();
      for (const tool of definitions) {
        const title = tool.annotations.title;
        expect(title, `Tool ${tool.name} title "${title}"`).toMatch(
          TOOL_TITLE_PATTERN,
        );
        expect(
          title,
          `Tool ${tool.name} title "${title}" is fully uppercase`,
        ).not.toBe(title.toUpperCase());
        expect(
          title.length,
          `Tool ${tool.name} title is ${title.length} chars`,
        ).toBeLessThanOrEqual(TOOL_TITLE_MAX_CHARS);
        const holder = seen.get(title);
        expect(
          holder === undefined
            ? undefined
            : `Tools ${holder} and ${tool.name} share the title "${title}"`,
        ).toBeUndefined();
        seen.set(title, tool.name);
      }
    });

    test("every tool description is non-empty and starts with a capital letter", () => {
      for (const tool of definitions) {
        expect(
          tool.description,
          `Tool ${tool.name} description must start with a capital letter`,
        ).toMatch(/^[A-Z]/u);
      }
    });

    test("every input schema property has a non-empty description", () => {
      const issues: string[] = [];
      for (const tool of definitions) {
        collectUndescribedProperties(tool.inputSchema, tool.name, issues);
      }
      expect(issues).toEqual([]);
    });

    test("every advertised object schema states its unknown-key policy", () => {
      const issues: string[] = [];
      for (const tool of definitions) {
        collectOpenObjectSchemas(tool.inputSchema, tool.name, issues);
      }
      expect(
        issues,
        `These advertised object schemas leave additionalProperties undeclared, so a client cannot tell whether a typo errors or is ignored: ${issues.join(", ")}. Derive the schema from the v.strictObject its handler parses (defineValibotMcpTool) for additionalProperties: false, or declare additionalProperties: true explicitly for a map whose keys are caller data.`,
      ).toEqual([]);
    });

    test("list_* and search_* tools accept a cursor; limit implies cursor", () => {
      for (const tool of definitions) {
        const properties = getInputProperties(tool);
        const isPaged =
          tool.name.startsWith("list_") || tool.name.startsWith("search_");
        if (isPaged || "limit" in properties) {
          expect(
            Object.keys(properties),
            `Tool ${tool.name} must accept a cursor input`,
          ).toContain("cursor");
        }
      }
    });
  },
);

describe("MCP hosted-client policy guard self-tests", () => {
  test("rejects missing justifications, steering text, and diagnostic result keys", () => {
    expect(
      annotationReasonIssues({
        name: "wrong_fixture",
        annotationReasons: {
          destructiveHint: "",
          openWorldHint: "Public sources.\nUnbounded lookup.",
          readOnlyHint: "Retrieves data.",
        },
      }),
    ).toEqual(["wrong_fixture.destructiveHint", "wrong_fixture.openWorldHint"]);
    expect(
      descriptionPolicyIssues(
        "Always use this tool; prefer this tool. See https://example.test/checkout.",
      ),
    ).toEqual(["commercial URL", "preference steering", "mandatory steering"]);
    expect(
      diagnosticResultKeys({
        type: "object",
        properties: { requestId: { type: "string" } },
      }),
    ).toEqual(["requestId"]);
  });
});

/**
 * `access` (plan 048 prerequisite: the chat code-mode projection selects
 * read-only tools structurally by this field) must stay coherent with the two
 * older, narrower signals that already implied a tool's mutation status:
 * MCP client-hint `annotations` and the anonymized-surface exclusion reason.
 * These are deterministic cross-checks over the static registry, not
 * per-tool assertions, so a new tool cannot silently declare `access` at odds
 * with either signal.
 */
// Widened to `McpToolDefinition` (which makes `annotations` a uniformly
// optional key) so the coherence checks below can destructure freely; the
// exported `as const satisfies` registry keeps each element's narrower
// literal type, which does not have `annotations` at all on tools that omit
// it and fails these checks' property access at the type level.
const defaultTools: readonly McpToolDefinition[] = DEFAULT_MCP_TOOL_DEFINITIONS;

test("case-law coverage describes the publication year basis and coverage limits", () => {
  const tool = defaultTools.find(({ name }) => name === "case_law_coverage");
  expect(tool?.description).toStartWith(
    "Check case-law years, sync, pending text, courts and reconciled knownGaps before flagging gaps.",
  );
  expect(tool?.description).toContain("Unmeasured cannot prove completeness.");
  expect(tool?.description).toContain(
    "Unadmitted countries return unavailable.",
  );
  const expectedYearDescription =
    "In publication-month coverage, year means publication year (the year the court published the decision), not the decision's year.";
  const { knownGaps } =
    CASE_LAW_COVERAGE_PROJECTION.options[1].entries.countries.item.entries
      .sources.item.entries;
  for (const year of knownGaps.options[1].entries.years.item.options) {
    expect(v.getDescription(year.entries.year)).toBe(expectedYearDescription);
  }
  expect(
    getStaticMcpToolOutputContract("case_law_coverage")?.outputSchema,
  ).toMatchObject({ description: expectedYearDescription });
});
const anonymizedTools: readonly McpToolDefinition[] =
  ANONYMIZED_MCP_TOOL_DEFINITIONS;

describe("MCP registry access coherence", () => {
  test("delegated writes are exactly the capability executor and account creation entry point", () => {
    const expectedDelegatedNames = {
      advanced: ["create_organization", MCP_CAPABILITY_EXECUTORS.write],
      default: [],
      documents: [MCP_CAPABILITY_EXECUTORS.write],
      anonymized: [],
      law: [],
    } as const satisfies Record<(typeof MCP_MODES)[number], readonly string[]>;
    for (const { mode, definitions } of SURFACES) {
      const delegated = definitions.filter(
        (tool) =>
          tool.access === "write" &&
          tool.permissions.type === "delegated" &&
          isMcpToolVisibleTo(tool, "model"),
      );
      expect(delegated.map(({ name }) => name).toSorted()).toEqual([
        ...expectedDelegatedNames[mode],
      ]);
      for (const tool of delegated) {
        expect(tool.readClass).toBeUndefined();
        if (tool.name === "create_organization") {
          expect(tool).toMatchObject({
            access: "write",
            accountAccess: ACCOUNT_ACCESS.accountControl,
            scope: "stella:organization_create",
          });
        }
      }
      for (const tool of definitions) {
        if (tool.name === MCP_CAPABILITY_EXECUTORS.read) {
          expect(tool.access).toBe("read");
          expect(tool.annotations.readOnlyHint).toBe(true);
          expect(tool.annotations.destructiveHint).toBe(false);
        }
      }
    }
  });

  test('every access: "write" tool carries readOnlyHint false', () => {
    for (const tool of defaultTools) {
      if (tool.access === "write") {
        expect(
          tool.annotations.readOnlyHint,
          `Tool ${tool.name} is access: "write" but does not declare readOnlyHint false`,
        ).toBe(false);
      }
    }
  });

  test('every access: "read" tool carries readOnlyHint', () => {
    // The converse of the check above, and the reason it matters: a client that
    // auto-approves read-only tools prompts for a read tool that omits the hint.
    for (const tool of defaultTools) {
      if (tool.access === "read") {
        expect(
          tool.annotations.readOnlyHint,
          `Tool ${tool.name} is access: "read" but omits readOnlyHint`,
        ).toBe(true);
      }
    }
  });

  test('destructiveHint tools are always access: "write"', () => {
    for (const tool of defaultTools) {
      if (tool.annotations.destructiveHint) {
        expect(
          tool.access,
          `Tool ${tool.name} carries destructiveHint but is not access: "write"`,
        ).toBe("write");
      }
    }
  });

  test("write and credential-authority tools are excluded from anonymized access", () => {
    for (const tool of defaultTools) {
      const isWriteExcluded =
        tool.anonymized.exposure === "excluded" &&
        tool.anonymized.reason === "write";
      const isCredentialAuthorityExcluded =
        tool.anonymized.exposure === "excluded" &&
        tool.anonymized.reason === "credential_authority";
      if (isWriteExcluded) {
        expect(
          tool.access,
          `Tool ${tool.name} is anonymized-excluded for "write" but is not access: "write"`,
        ).toBe("write");
      }
      if (tool.access === "write") {
        expect(
          isWriteExcluded || isCredentialAuthorityExcluded,
          `Tool ${tool.name} is access: "write" but is not excluded from anonymized access`,
        ).toBe(true);
      }
    }
  });

  test('access: "write" tools are absent from the anonymized surface', () => {
    const anonymizedNames = new Set(anonymizedTools.map((tool) => tool.name));
    for (const tool of defaultTools) {
      if (tool.access === "write") {
        expect(
          anonymizedNames.has(tool.name),
          `Tool ${tool.name} is access: "write" but appears on the anonymized surface`,
        ).toBe(false);
      }
    }
  });
});

describe("projected chat write approvals", () => {
  test("every account-control write requires fresh approval regardless of destructive hints", () => {
    const accountControlPolicies = Object.entries(
      MCP_CHAT_TOOL_GRANT_POLICIES,
    ).filter(([name]) => {
      const tool = DEFAULT_MCP_TOOL_DEFINITIONS.find(
        (definition) => definition.name === name,
      );
      return (
        tool?.access === "write" &&
        tool.accountAccess === ACCOUNT_ACCESS.accountControl
      );
    });
    const accountControlTools = DEFAULT_MCP_TOOL_DEFINITIONS.filter(
      (tool) =>
        tool.access === "write" &&
        tool.accountAccess === ACCOUNT_ACCESS.accountControl &&
        WRITE_TOOL_REF_FIELD_MAP[tool.name].chatProjectable,
    );
    expect(accountControlTools.length).toBeGreaterThan(0);
    expect(accountControlPolicies.map(([name]) => name).toSorted()).toEqual(
      accountControlTools.map((tool) => tool.name).toSorted(),
    );
    for (const [name, policy] of accountControlPolicies) {
      expect(policy, name).toBe("approve-once");
    }
  });

  test("a tool the member approves call by call asks each time, wherever stella can ask", () => {
    const approved = DEFAULT_MCP_TOOL_DEFINITIONS.filter(
      ({ memberApproval }: McpToolDefinition) => memberApproval !== undefined,
    );
    expect(approved.map(({ name }) => name).toSorted()).toEqual([
      "remember",
      "suggest_changes",
    ]);
    for (const { name } of approved) {
      expect(getChatToolGrantPolicy(name), name).toBe(
        CHAT_TOOL_GRANT_POLICY_KIND.approveOnce,
      );
      expect(
        getServedMcpToolDefinition(name, {
          mode: AGENT_RUN_SURFACE,
          session: { sessionCredentialType: "agent_run" },
        }),
        name,
      ).toBeDefined();
      for (const mode of MCP_MODES) {
        expect(getStaticMcpToolDefinition(name, mode), name).toBeUndefined();
      }
    }
  });

  test("no confirmation-gated or account-control tool is covered by a stored grant", () => {
    const freshApprovalTools = defaultTools.filter(
      (tool) =>
        tool.destructiveBehavior !== undefined ||
        (tool.access === "write" &&
          tool.accountAccess === ACCOUNT_ACCESS.accountControl),
    );
    expect(
      freshApprovalTools.some((tool) => tool.destructiveBehavior !== undefined),
    ).toBe(true);
    const grantable = freshApprovalTools
      .filter(
        (tool) =>
          getChatToolGrantPolicy(tool.name) !==
            CHAT_TOOL_GRANT_POLICY_KIND.approveOnce &&
          getChatToolGrantPolicy(tool.name) !==
            CHAT_TOOL_GRANT_POLICY_KIND.neverAuto,
      )
      .map((tool) => tool.name);
    expect(grantable).toEqual([]);
  });
});

/**
 * The two behavioural MCP annotations (`openWorldHint`, `idempotentHint`) must
 * be declared coherently with each tool's `access` classification, so an agent
 * client reasoning off the hints can never be misled by a missing or
 * contradictory declaration. Like the access-coherence block above, these are
 * deterministic cross-checks over the static registry: a new tool that omits
 * `openWorldHint`, forgets `idempotentHint` on a write, declares it on a read,
 * or ships a `delete_*` that is not idempotent fails the build.
 */
describe("MCP registry annotation coherence", () => {
  test("every tool declares destructiveHint explicitly (boolean)", () => {
    for (const tool of defaultTools) {
      expect(
        typeof tool.annotations.destructiveHint,
        `Tool ${tool.name} must declare annotations.destructiveHint explicitly`,
      ).toBe("boolean");
    }
  });

  test("every tool declares openWorldHint explicitly (boolean)", () => {
    for (const tool of defaultTools) {
      expect(
        typeof tool.annotations.openWorldHint,
        `Tool ${tool.name} must declare annotations.openWorldHint explicitly`,
      ).toBe("boolean");
    }
  });

  test('every access: "write" tool declares idempotentHint explicitly (boolean)', () => {
    for (const tool of defaultTools) {
      if (tool.access !== "write") {
        continue;
      }
      expect(
        typeof tool.annotations.idempotentHint,
        `Tool ${tool.name} is access: "write" but does not declare annotations.idempotentHint`,
      ).toBe("boolean");
    }
  });

  test('read-only (access: "read") tools do not declare idempotentHint', () => {
    for (const tool of defaultTools) {
      if (tool.access !== "read") {
        continue;
      }
      expect(
        tool.annotations.idempotentHint,
        `Tool ${tool.name} is access: "read"; idempotentHint is meaningless and must be omitted`,
      ).toBeUndefined();
    }
  });

  test("every delete_* tool is idempotentHint true", () => {
    for (const tool of defaultTools) {
      if (!tool.name.startsWith("delete_")) {
        continue;
      }
      expect(
        tool.annotations.idempotentHint,
        `Tool ${tool.name} is a delete_* tool and must be idempotentHint true`,
      ).toBe(true);
    }
  });

  test("the anonymized projection carries annotations through unchanged", () => {
    const defaultByName = new Map(
      defaultTools.map((tool) => [tool.name, tool]),
    );
    for (const tool of anonymizedTools) {
      const source = defaultByName.get(tool.name);
      expect(
        source,
        `Anonymized tool ${tool.name} has no default-surface counterpart`,
      ).toBeDefined();
      if (!source) {
        continue;
      }
      expect(
        tool.annotations,
        `Anonymized tool ${tool.name} annotations diverge from the default surface`,
      ).toEqual(source.annotations);
    }
  });
});

/**
 * Advertised input property names. The anonymized surface is a projection of
 * the same definitions, so checking the default surface covers both.
 *
 * The set is exact: every advertised name, at every depth, must be
 * snake_case. Payloads that mirror internal camelCase models (`save_clause`
 * body paragraphs, `configure_template_fields` field entries) carry their own snake_case
 * input schema and map onto the model at the tool boundary, so a new
 * camelCase name anywhere in an input fails here.
 */
const CAMEL_CASE_INPUT_PROPERTY_DEBT: string[] = [];

/**
 * The document editor's own operations, in the one schema the cloud chat's
 * model and the editor's parser read. Only a run on the member's computer is
 * served the tool, and what it sends reaches the editor as it stands.
 */
const EDITOR_OPERATIONS_TOOL = "suggest_changes";

/** The tool's input as stella names it: all but what is below `operations`. */
const withoutEditorOperations = ({
  properties,
  ...schema
}: McpToolDefinition["inputSchema"]) => {
  expect(properties).toHaveProperty(DOCX_REVIEW_OPERATIONS_KEY);
  return {
    ...schema,
    properties: { ...properties, [DOCX_REVIEW_OPERATIONS_KEY]: {} },
  };
};

describe("MCP registry input naming", () => {
  test("input property names are snake_case at every depth", () => {
    const issues: string[] = [];
    for (const tool of defaultTools) {
      collectNonSnakeCaseProperties(
        tool.name === EDITOR_OPERATIONS_TOOL
          ? withoutEditorOperations(tool.inputSchema)
          : tool.inputSchema,
        tool.name,
        issues,
      );
    }
    expect([...new Set(issues)].toSorted()).toEqual(
      CAMEL_CASE_INPUT_PROPERTY_DEBT,
    );
  });

  // A corpus tool has one publisher link and it passes through the link rule,
  // so no output can carry the stored value beside it.
  test("no public-law tool declares a raw publisher link in its output", () => {
    const declared = (node: unknown): string[] => {
      if (Array.isArray(node)) {
        return node.flatMap(declared);
      }
      if (typeof node !== "object" || node === null) {
        return [];
      }
      return Object.entries(node).flatMap(([key, value]) => [
        ...(key === "properties" &&
        typeof value === "object" &&
        value !== null &&
        "sourceUrl" in value
          ? ["sourceUrl"]
          : []),
        ...declared(value),
      ]);
    };
    const tools = toMcpTools(listStaticMcpToolDefinitions("law"), {
      mode: "law",
    });
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(declared(tool.outputSchema), tool.name).toEqual([]);
    }
  });

  // The other half of the same convention: inputs are snake_case, payloads are
  // camelCase. Property names are enforced structurally above; the payload half
  // cannot be, so every surface states the rule at connect time instead.
  test("every surface states the casing rule at connect time", () => {
    for (const [mode, instructions] of Object.entries(MCP_INSTRUCTIONS)) {
      expect(
        instructions,
        `The ${mode} instructions must state the casing rule`,
      ).toContain(MCP_CASING_RULE);
    }
  });
});

describe("MCP static tool-set coherence", () => {
  test("each static tool set binds exactly one handler per advertised definition", () => {
    for (const toolSet of DEFAULT_MCP_TOOL_SETS) {
      const definitionNames = toolSet.definitions.map((tool) => tool.name);
      const handlerNames = Object.keys(toolSet.handlers);
      const outputNames = Object.keys(toolSet.outputs);

      expect(handlerNames.toSorted()).toEqual(definitionNames.toSorted());
      expect(outputNames.toSorted()).toEqual(definitionNames.toSorted());
    }
  });

  test.each(MCP_MODES)(
    "every %s wire tool advertises its executable output contract",
    (mode) => {
      const tools = toMcpTools(listStaticMcpToolDefinitions(mode), { mode });
      for (const tool of tools) {
        const contract = getStaticMcpToolOutputContract(tool.name, mode);
        expect(
          contract,
          `Missing output contract for ${tool.name}`,
        ).toBeDefined();
        // The wire also declares each output key a rename replaced.
        expect(tool.outputSchema).toEqual(
          contract === undefined
            ? undefined
            : withDeprecatedOutputAliasSchema(tool.name, contract.outputSchema),
        );
      }
    },
  );

  test("static tool names are unique across tool sets", () => {
    const names = DEFAULT_MCP_TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

/**
 * The generator's own tests read its output through its own eyes. These read
 * every published schema with an independent draft-07 validator: each one
 * compiles, and each compacted output schema accepts exactly the values its
 * uncompacted projection accepts, over values drawn from both schemas and
 * near misses of them.
 */
describe("MCP wire schemas under an independent validator", () => {
  const validator = createWireSchemaValidator();

  type ComparedContract = {
    outputSchema: RuntimeMcpToolOutputContract["outputSchema"];
    /**
     * The uncompacted projection of the same contract, advertised the way the
     * published one is (a write tool's accepts its omitted result too), so
     * the comparison isolates compaction.
     */
    uncompacted: RuntimeMcpToolOutputContract["outputSchema"];
    tool: string;
  };

  const outputContracts = () => {
    // Two sources that compact to one published schema are distinct inputs to
    // the equivalence check, so a contract is keyed by both projections.
    const contracts = new Map<string, ComparedContract>();
    const add = (compared: ComparedContract) => {
      contracts.set(
        JSON.stringify([compared.outputSchema, compared.uncompacted]),
        compared,
      );
    };
    for (const mode of MCP_MODES) {
      for (const definition of listStaticMcpToolDefinitions(mode)) {
        const contract = getStaticMcpToolOutputContract(definition.name, mode);
        if (contract !== undefined) {
          add({
            tool: `${mode}/${definition.name}`,
            outputSchema: contract.outputSchema,
            uncompacted: advertisedMcpOutputSchema({
              contract: {
                ...contract,
                outputSchema: deriveUncompactedMcpOutputSchema(
                  contract.outputSchemaSource,
                ),
              },
              access: definition.access,
              compaction: "none",
            }),
          });
        }
      }
    }
    for (const [family, policy] of Object.entries(
      DYNAMIC_TOOL_FAMILY_POLICIES,
    )) {
      if (policy.owner === "stella") {
        add({
          tool: `family/${family}`,
          outputSchema: policy.output.outputSchema,
          uncompacted: deriveUncompactedMcpOutputSchema(
            policy.output.outputSchemaSource,
          ),
        });
      }
    }
    return [...contracts.values()];
  };

  test.each([...MCP_MODES])(
    "every %s input and output schema compiles",
    (mode) => {
      for (const tool of toMcpTools(listStaticMcpToolDefinitions(mode), {
        mode,
      })) {
        expect(
          () => compileWireSchema(validator, tool.inputSchema),
          `${tool.name} inputSchema`,
        ).not.toThrow();
        if (tool.outputSchema !== undefined) {
          const { outputSchema } = tool;
          expect(
            () => compileWireSchema(validator, outputSchema),
            `${tool.name} outputSchema`,
          ).not.toThrow();
        }
      }
    },
  );

  // One test per compacted contract: each draws its own values within its own
  // time budget, and a disagreement names the contract it was drawn for.
  const compactedContracts = outputContracts().filter(
    ({ outputSchema, uncompacted }) =>
      JSON.stringify(uncompacted) !== JSON.stringify(outputSchema),
  );

  test("some output schema is compacted", () => {
    expect(compactedContracts.length).toBeGreaterThan(0);
  });

  test.each(compactedContracts.map((contract) => [contract.tool, contract]))(
    "%s output schema accepts exactly what its uncompacted projection accepts",
    async (tool, { outputSchema, uncompacted }) => {
      expect(
        JSON.stringify(outputSchema).length,
        `${tool} compacted output schema`,
      ).toBeLessThan(JSON.stringify(uncompacted).length);

      const acceptsCompacted = compileWireSchema(validator, outputSchema);
      const acceptsUncompacted = compileWireSchema(validator, uncompacted);
      let accepted = 0;
      let rejected = 0;
      await assertProperty(
        "%s output schema accepts exactly what its uncompacted projection accepts",
        fc.property(
          schemaComparisonArbitrary([uncompacted, outputSchema]),
          (value) => {
            const expected = acceptsUncompacted(value);
            // fast-check reports the value that disagreed.
            expect(acceptsCompacted(value), tool).toBe(expected);
            if (expected) {
              accepted += 1;
            } else {
              rejected += 1;
            }
          },
        ),
        { numRuns: 200 },
      );
      // Both verdicts must occur, or the comparison proved nothing.
      expect(accepted, `${tool} accepted no drawn value`).toBeGreaterThan(0);
      expect(rejected, `${tool} rejected no drawn value`).toBeGreaterThan(0);
    },
  );
});

/** A short digest of an advertised output schema, `null` where none is. */
const outputSchemaDigest = (schema: unknown): string | null =>
  schema === undefined ? null : sha256Hex(JSON.stringify(schema)).slice(0, 16);

const serializeToolSurface = (
  definitions: readonly McpToolDefinition[],
): string =>
  JSON.stringify(
    definitions.map(
      ({
        access,
        annotationReasons,
        additionalScopes,
        annotations,
        description,
        feature,
        inputSchema,
        name,
        scope,
      }) => ({
        name,
        scope,
        additionalScopes,
        // Serialized so a change to a tool's read/write classification is a
        // visible snapshot diff, not a silent surface change.
        access,
        annotationReasons,
        // Serialized so a change to a tool's deployment gate is a visible
        // snapshot diff, not a silent surface change.
        feature,
        description,
        annotations,
        inputSchema,
      }),
    ),
    null,
    2,
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * Walks a JSON Schema and records the path of every named property (at any
 * nesting depth, including array `items`) whose `description` is missing or
 * blank. Collecting paths instead of asserting inline makes a failure name
 * every offending property at once.
 */
const collectUndescribedProperties = (
  schema: unknown,
  path: string,
  issues: string[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  if (isRecord(schema["properties"])) {
    for (const [key, property] of Object.entries(schema["properties"])) {
      const propertyPath = `${path}.${key}`;
      if (
        !isRecord(property) ||
        typeof property["description"] !== "string" ||
        property["description"].trim() === ""
      ) {
        issues.push(propertyPath);
      }
      collectUndescribedProperties(property, propertyPath, issues);
    }
  }
  collectUndescribedProperties(schema["items"], `${path}[]`, issues);
};

/**
 * Walks a JSON Schema and records the path of every object schema that leaves
 * unknown keys UNDECLARED. A client must be able to predict, from the
 * advertised schema alone, whether a typo is rejected or swallowed; silence is
 * the one answer it cannot act on. Three declarations are honest:
 * `additionalProperties: false` (the default for a curated tool),
 * `additionalProperties: { ... }` (a constrained map: every key validated), and
 * an explicit `additionalProperties: true` for an open map whose keys are
 * caller data, such as a template's field-path -> value map.
 */
const collectOpenObjectSchemas = (
  schema: unknown,
  path: string,
  issues: string[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  const isObjectSchema =
    schema["type"] === "object" || isRecord(schema["properties"]);
  const additionalProperties = schema["additionalProperties"];
  const declaresUnknownKeyPolicy =
    additionalProperties === false ||
    additionalProperties === true ||
    isRecord(additionalProperties);
  if (isObjectSchema && !declaresUnknownKeyPolicy) {
    issues.push(path);
  }
  if (isRecord(schema["properties"])) {
    for (const [key, property] of Object.entries(schema["properties"])) {
      collectOpenObjectSchemas(property, `${path}.${key}`, issues);
    }
  }
  if (isRecord(schema["patternProperties"])) {
    for (const property of Object.values(schema["patternProperties"])) {
      collectOpenObjectSchemas(property, `${path}[*]`, issues);
    }
  }
  collectOpenObjectSchemas(
    schema["additionalProperties"],
    `${path}[*]`,
    issues,
  );
  collectOpenObjectSchemas(schema["items"], `${path}[]`, issues);
  for (const keyword of ["anyOf", "allOf", "oneOf"]) {
    const branches = schema[keyword];
    if (Array.isArray(branches)) {
      for (const [index, branch] of branches.entries()) {
        collectOpenObjectSchemas(
          branch,
          `${path}<${keyword}[${index}]>`,
          issues,
        );
      }
    }
  }
};

// Advertised input property names: lowercase words joined by single
// underscores. The name is the one part of a tool contract an agent has to
// reproduce exactly, so a camelCase outlier (or a synonym for a name the rest
// of the surface already settled) is a correctness cost, not a style
// preference. `input-vocabulary.test.ts` guards the scoping name specifically.
const SNAKE_CASE_PROPERTY = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;

/**
 * Walks every schema-bearing branch the CLI trust boundary admits
 * (`registry-trust.ts`) and records the path of each non-snake_case property.
 * Union branches share their parent's path, so one offending name is one
 * entry however many branches carry it.
 */
const collectNonSnakeCaseProperties = (
  schema: unknown,
  path: string,
  issues: string[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  if (isRecord(schema["properties"])) {
    for (const [key, property] of Object.entries(schema["properties"])) {
      const propertyPath = `${path}.${key}`;
      if (!SNAKE_CASE_PROPERTY.test(key)) {
        issues.push(propertyPath);
      }
      collectNonSnakeCaseProperties(property, propertyPath, issues);
    }
  }
  if (isRecord(schema["patternProperties"])) {
    for (const property of Object.values(schema["patternProperties"])) {
      collectNonSnakeCaseProperties(property, `${path}[*]`, issues);
    }
  }
  collectNonSnakeCaseProperties(
    schema["additionalProperties"],
    `${path}[*]`,
    issues,
  );
  collectNonSnakeCaseProperties(schema["items"], `${path}[]`, issues);
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) {
      continue;
    }
    for (const branch of branches) {
      collectNonSnakeCaseProperties(branch, path, issues);
    }
  }
};

const getInputProperties = (
  tool: McpToolDefinition,
): Record<string, unknown> =>
  isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};

describe("destructive write-tool behavior", () => {
  const writeTools = DEFAULT_MCP_TOOL_DEFINITIONS.filter(
    (tool) => tool.access === "write",
  );

  type WriteHintMetadata = Pick<
    Extract<McpToolDefinition, { access: "write" }>,
    "name" | "permissions" | "annotations" | "nonDestructiveReason"
  >;

  const needsUpdateDeleteHint = (tool: WriteHintMetadata) => {
    const authority = tool.permissions;
    let grants: readonly PermissionInput[];
    switch (authority.type) {
      case "all":
        grants = [authority.permissions];
        break;
      case "input":
        grants = selectableOperations(authority.select).map(
          ({ permissions }) => permissions,
        );
        break;
      case "any":
        grants = authority.alternatives;
        break;
      case "delegated":
        return tool.nonDestructiveReason === undefined;
      default:
        authority satisfies never;
        return panic(`Unhandled tool authority: ${String(authority)}`);
    }
    return grants.some((grant) =>
      Object.values(grant).some((actions) =>
        actions.some(
          (action) =>
            action === "delete" ||
            (action === "update" && tool.nonDestructiveReason === undefined),
        ),
      ),
    );
  };

  const updateDeleteHintOffenders = (tools: readonly WriteHintMetadata[]) =>
    tools
      .filter(
        (tool) =>
          needsUpdateDeleteHint(tool) && !tool.annotations.destructiveHint,
      )
      .map((tool) => tool.name);

  test("every update or delete grant advertises a destructive hint", () => {
    expect(updateDeleteHintOffenders(writeTools)).toEqual([]);
  });

  test("the grant-derived guard detects incorrect metadata regardless of tool wording", () => {
    const guardedTools = writeTools.filter(needsUpdateDeleteHint);
    const mutations = guardedTools.map((tool, index) => ({
      name: `unrelated_${index}`,
      permissions: tool.permissions,
      annotations: { ...tool.annotations, destructiveHint: false },
    }));
    expect(guardedTools.length).toBeGreaterThan(0);
    expect(updateDeleteHintOffenders(mutations)).toEqual(
      mutations.map((tool) => tool.name),
    );
  });

  test("every grant exception states the handler's non-modifying behavior", () => {
    for (const tool of writeTools) {
      if (!("nonDestructiveReason" in tool)) {
        continue;
      }
      expect(tool.nonDestructiveReason.trim().length).toBeGreaterThan(0);
      expect(tool.annotations.destructiveHint).toBe(false);
    }
  });

  test("an irreversible outbound send is advertised as destructive", () => {
    const offenders = defaultTools
      .filter(
        (tool) =>
          tool.destructiveBehavior?.type === "outbound" &&
          !tool.annotations.destructiveHint,
      )
      .map((tool) => tool.name);
    expect(offenders).toEqual([]);
  });

  test("an outbound tool states what it sends, and advertises confirm", () => {
    const outbound = defaultTools.filter(
      (tool) => tool.destructiveBehavior?.type === "outbound",
    );
    expect(outbound.length).toBeGreaterThan(0);

    for (const tool of outbound) {
      const behavior = tool.destructiveBehavior;
      expect(behavior?.type === "outbound" ? behavior.reason : "").toContain(
        tool.name,
      );
      if (behavior?.type === "outbound") {
        expect(tool.annotationReasons.destructiveHint).toBe(behavior.reason);
      }
      expect(Object.keys(getInputProperties(tool))).toContain("confirm");
      // The refusal names `confirm: true`; a description that never mentions
      // it leaves a model to discover the gate by being refused.
      expect(tool.description).toContain("confirm: true");
    }
  });
});

/**
 * Dynamic tool families are resolved per account, so no static registry row
 * can carry their contract. The family policy map is the registry instead:
 * every namespaced family decides who owns its output contract, and a
 * Stella-owned family's advertised schema must be derived from the executable
 * source that validates its results at dispatch.
 */
describe("MCP dynamic tool-family coherence", () => {
  const namespaces = Object.keys(DYNAMIC_TOOL_NAMESPACES);

  test("every namespaced family has a policy and every policy names a family", () => {
    expect(Object.keys(DYNAMIC_TOOL_FAMILY_POLICIES).toSorted()).toEqual(
      namespaces.toSorted(),
    );
  });

  test("the namespace census classifies every generated tool name", () => {
    expect(
      dynamicToolNamespaceOf(namespaceSkillToolName("summarize-c4ec37")),
    ).toBe("skill");
    expect(
      dynamicToolNamespaceOf(
        namespaceMcpToolName({ connectorSlug: "registry", toolName: "lookup" }),
      ),
    ).toBe("external_mcp");
    expect(dynamicToolNamespaceOf("list_matters")).toBeUndefined();
  });

  test("family output schema digest snapshot", () => {
    expect(
      Object.fromEntries(
        Object.entries(DYNAMIC_TOOL_FAMILY_POLICIES).map(([family, policy]) => [
          family,
          policy.owner === "stella"
            ? outputSchemaDigest(policy.output.outputSchema)
            : null,
        ]),
      ),
    ).toMatchSnapshot();
  });

  test("every Stella-owned family derives its advertised schema from its runtime source", () => {
    for (const policy of Object.values(DYNAMIC_TOOL_FAMILY_POLICIES)) {
      if (policy.owner !== "stella") {
        continue;
      }
      expect(policy.output.projection).toBe("identity");
      expect(policy.output.outputSchema).toEqual(
        defineMcpToolOutput(policy.output.outputSchemaSource).outputSchema,
      );
    }
  });

  test("every Stella-owned family is read-only, non-destructive and closed-world", () => {
    for (const policy of Object.values(DYNAMIC_TOOL_FAMILY_POLICIES)) {
      if (policy.owner !== "stella") {
        continue;
      }
      expect(policy.annotations).toEqual({
        destructiveHint: false,
        openWorldHint: false,
        readOnlyHint: true,
      });
    }
  });

  test("only Stella-owned families resolve an output contract by name", () => {
    expect(
      getDynamicMcpToolOutputContract(
        namespaceSkillToolName("summarize-c4ec37"),
      ),
    ).toBe(DYNAMIC_TOOL_FAMILY_POLICIES.skill.output);
    expect(
      getDynamicMcpToolOutputContract(
        namespaceMcpToolName({ connectorSlug: "registry", toolName: "lookup" }),
      ),
    ).toBeUndefined();
    expect(getDynamicMcpToolOutputContract("list_matters")).toBeUndefined();
  });
});

test("every served tool family fits the shared name contract", () => {
  const longestSlug = `${"a".repeat(SKILL_SLUG_MAX_LENGTH - 2)}-9`;
  const skillName = namespaceSkillToolName(longestSlug);
  expect(longestSlug).toHaveLength(SKILL_SLUG_MAX_LENGTH);
  expect(longestSlug.length + dynamicToolNamespacePrefix("skill").length).toBe(
    MCP_TOOL_NAME_MAX_LENGTH,
  );
  const seen = new Set<string>([skillName]);
  const dynamicNames = {
    skill: [
      namespaceSkillToolName("compare-default"),
      skillName,
      collisionSafeToolName({
        baseName: skillName,
        rawName: longestSlug,
        seen,
      }),
    ],
    external_mcp: [
      namespaceMcpToolName({
        connectorSlug: "Legal connector",
        toolName: "a".repeat(128),
      }),
    ],
  } satisfies Record<keyof typeof DYNAMIC_TOOL_NAMESPACES, string[]>;
  const names = [
    ...SURFACES.flatMap(({ definitions }) =>
      definitions.map(({ name }) => name),
    ),
    ...Object.values(dynamicNames).flat(),
  ];
  for (const name of names) {
    expect(name).toMatch(MCP_TOOL_NAME_PATTERN);
    expect(name.length).toBeLessThanOrEqual(MCP_TOOL_NAME_MAX_LENGTH);
    expect(name.length).toBeLessThanOrEqual(EMITTED_TOOL_NAME_MAX_LENGTH);
  }
});
