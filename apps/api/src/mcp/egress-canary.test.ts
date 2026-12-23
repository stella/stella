import type { CallToolResult } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import type {
  RecordCellState,
  RecordProvenance,
  RecordResult,
} from "@stll/api-contract/record-cell";
import { SEARCH_PAGINATION_COMPLETE } from "@stll/api-contract/search";
import { cents } from "@stll/money";

import { BILLING_STATUS, INVOICE_BILLING_PURPOSE } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { toSafeId } from "@/api/lib/branded-types";
import { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import type { ClauseParagraph, ClauseRun } from "@/api/lib/clauses/types";
import { encryptContent } from "@/api/lib/content-encryption";
import { documentMiss } from "@/api/lib/legal-search/legal-answer-basis";
import type {
  McpErrorAttachment,
  McpValidationIssue,
} from "@/api/mcp/error-codes";
import type { AnonymizingMcpToolName } from "@/api/mcp/static-tool-definitions";
import {
  type InternalToolError,
  isMcpEgressPlan,
  type McpEgressPlan,
  type McpToolResponse,
} from "@/api/mcp/tool-types";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import type { Filled } from "@/api/tests/helpers/filled";
import {
  invoiceDetailRowFixture,
  invoiceListRowFixture,
} from "@/api/tests/helpers/invoice-tool-fixtures";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

/**
 * Registry-driven canary corpus over the MCP anonymized surface (plan 049,
 * Phase 0). This is the structural guard for the bug class both shipped
 * leaks shared: a tool's `textFields` declaration and its handler's actual
 * `McpStructuredTextField` pushes are hand-maintained twins with nothing
 * forcing them to describe the same fields (Wave 1: `read_document` declared
 * `versions[].label`/`description` but never pushed them; Wave 4: a
 * fail-closed guard in `readClauseDetail` could skip a push entirely).
 *
 * Mechanics: for every tool the registry marks `exposure: "anonymize"`, a
 * fixture seeds a unique per-declared-field token into the handler's backing
 * store (a minimal scopedDb/safeDb test double, or a mocked plain backing
 * function for a handful of workspace/template lookups), calls the real
 * exported tool handler directly (`mcpToolHandler(<MODULE>_TOOL_SET, name)`, bypassing
 * only the outer schema/permission dispatch in `tools.ts`), and runs the
 * result through the real, unmocked `finalizeMcpEgress` in anonymized mode.
 * Two assertions close the loop: (a) no seed token survives anywhere in the
 * serialized result (no leak), and (b) every seed token was actually queued
 * into an `anonymizeTextFields` call (proving the declared field was really
 * pushed by production code, not merely documented). Checking (b) against the
 * anonymizer's call arguments rather than walking the output by path string
 * sidesteps a real wrinkle found while building this: several declared paths
 * (e.g. `fields[].value`) do not literally address the JSON the handler
 * returns (the real shape nests under `fields[].content.value`); the
 * declared strings are documentation of intent, not a parseable path
 * grammar, so a literal path-walker would be exactly as fragile here as the
 * design brief's Option A predicts.
 *
 * Each behavior case registers its tool through `canaryTestsFor`; the
 * completeness check compares that exercised set with the live registry in
 * both directions. There is no separate hand-maintained coverage list.
 *
 * Known, stated blind spot: `read_document`'s `compare_with_version_id`
 * (diff) branch loads DOCX bytes from S3 through `loadEntityVersionDocxText`
 * and diffs them with `buildLineDiffSegments`. Driving that for real needs an
 * actual DOCX fixture and an S3 double, which is out of scope for this
 * corpus; that one sub-case (`diff.segments[].text`) is exercised at the
 * egress-plan level instead of through the real handler (see the dedicated
 * test below). Every other declared field on every other tool, including
 * both compat variants, runs through the real production handler.
 */

// --- Shared anonymization/backing-handler mocks -----------------------

type AnonymizeTextFieldsInput = {
  catalogs?: unknown;
  fields: readonly string[];
  organizationId?: unknown;
  workspaceId?: unknown;
};

/** Empty catalogs, one entry per requested id, like the real loaders. */
const emptyCatalogsByWorkspace = async ({
  workspaceIds,
}: {
  workspaceIds: readonly string[];
}) =>
  await Promise.resolve(
    new Map(workspaceIds.map((workspaceId) => [workspaceId, []])),
  );

const anonymizeTextFieldsMock = mock(
  async ({ fields }: AnonymizeTextFieldsInput) =>
    await Promise.resolve(
      Result.ok({
        entityCount: fields.length,
        fields: fields.map((_field, index) => `[ANON_${index}]`),
        redactionMap: new Map<string, string>(),
      }),
    ),
);

type SearchProviderHit = {
  entityId: string;
  headline?: string | null;
  kind?: string;
  title: string;
  workspaceId: string;
  workspaceName?: string;
};

const searchProviderSearchMock = mock(
  async (): Promise<{
    hits: SearchProviderHit[];
    nextCursor: string | null;
    totalCount: number;
  }> => ({ hits: [], nextCursor: null, totalCount: 0 }),
);

const readWorkspaceHandlerMock = mock();
const readOverviewHandlerMock = mock();
const readWorkspaceContactsHandlerMock = mock();
const readWorkspaceMembersHandlerMock = mock();
const describeStoredTemplateMock = mock();
const templateDecideConditionsLogicMock = mock();
const loadOrgAIConfigMock = mock(
  async () => await Promise.resolve(Result.ok(null)),
);

const { finalizeToolEgress } = await import("@/api/mcp/egress");
const { serializeToolResult } = await import("@/api/mcp/tool-utils");
const finalizeMcpEgress = async (
  options: Omit<Parameters<typeof finalizeToolEgress>[0], "outputSchema">,
) =>
  serializeToolResult(
    await finalizeToolEgress(
      { ...options, outputSchema: undefined },
      {
        anonymizeTextFields: anonymizeTextFieldsMock,
        loadAnonymizationAllowlistCanonicalsByWorkspace:
          emptyCatalogsByWorkspace,
        loadAnonymizationGazetteerEntriesByWorkspace: emptyCatalogsByWorkspace,
      },
    ),
  );
const { ANONYMIZED_MCP_TOOL_DEFINITIONS } =
  await import("@/api/mcp/static-tool-definitions");
const { COMPAT_TOOL_SET } = await import("@/api/mcp/compat-tools");
const { STELLA_TOOL_SET } = await import("@/api/mcp/stella-tools");
const { DOCUMENT_TOOL_SET } = await import("@/api/mcp/document-tools");
const { MATTER_TOOL_SET } = await import("@/api/mcp/matter-tools");
const { SITE_NOTES_TOOL_SET } = await import("@/api/mcp/site-notes-tools");
const { TEMPLATE_TOOL_SET } = await import("@/api/mcp/template-tools");
const { BILLING_TOOL_SET } = await import("@/api/mcp/billing-tools");
const { KNOWLEDGE_TOOL_SET } = await import("@/api/mcp/knowledge-tools");
const { READER_ANNOTATION_TOOL_SET } =
  await import("@/api/mcp/reader-annotation-tools");

// --- Fixture harness ----------------------------------------------------

/** A unique, greppable token for one tool's one declared textFields entry. */
const mkSeed = (tool: string, index: number): string =>
  `SEED_${tool}_${index}_TOKEN`;

type KeysOfUnion<TValue> = TValue extends unknown ? keyof TValue : never;

/** Every part of a refusal, whichever branch of the union declares it. */
type RefusalPart = Extract<KeysOfUnion<InternalToolError>, string>;

type ChainableRows = {
  from: (...args: unknown[]) => ChainableRows;
  where: (...args: unknown[]) => ChainableRows;
  orderBy: (...args: unknown[]) => ChainableRows;
  innerJoin: (...args: unknown[]) => ChainableRows;
  leftJoin: (...args: unknown[]) => ChainableRows;
  limit: (...args: unknown[]) => Promise<readonly unknown[]>;
};

/**
 * A drizzle-shaped select chain covering every query in this corpus that
 * terminates at `.limit()`: every non-terminal method (`from`, `where`,
 * `orderBy`, the joins) returns the same synchronous builder, and the
 * terminal `.limit()` resolves to `rows`. The one query with no page limit
 * (the `loadUserNames` join inside `list_time_entries`) uses the bespoke
 * builder next to its call site instead, since a method cannot be both a
 * synchronous, further-chainable step and an awaitable terminus.
 */
const chainableRows = (rows: readonly unknown[]): ChainableRows => {
  const builder: ChainableRows = {
    from: () => builder,
    where: () => builder,
    orderBy: () => builder,
    innerJoin: () => builder,
    leftJoin: () => builder,
    limit: async () => rows,
  };
  return builder;
};

/** The listing row a full read of the canary matter starts from. */
const matterRows = (name: string): ChainableRows =>
  chainableRows([
    {
      id: "00000000-0000-4000-8000-0000000a0001",
      name,
      reference: "REF-1",
      status: "active",
      lastActivityAt: new Date("2026-01-01"),
      createdAt: new Date("2026-01-01"),
    },
  ]);

/** The listing row a full read of the canary clause starts from. */
const clauseRows = (title: string, description: string | null): ChainableRows =>
  chainableRows([
    {
      id: "00000000-0000-4000-8000-0000000000c2",
      title,
      categoryId: null,
      language: "en",
      description,
      currentVersion: 1,
      createdAt: new Date("2026-01-01"),
      createdAtCursor: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
    },
  ]);

/**
 * A `tx.select` stand-in for `list_time_entries`, whose handler runs two
 * distinct select queries against one scopedDb double inside a single call:
 * the entries page (terminates at `.limit()`), then a join resolving each
 * entry's user display name (terminates at `.where()`, no page limit). Each
 * call to the returned function advances to the next query, in the order
 * the handler issues them; the counter lives on a boxed object the factory
 * closes over so repeated calls advance correctly.
 */
const createEntriesAndUserNamesSelect = ({
  entryRows,
  userNameRows,
}: {
  entryRows: readonly unknown[];
  userNameRows: readonly unknown[];
}) => {
  const state = { call: 0 };
  return (..._args: unknown[]) => {
    state.call += 1;
    if (state.call === 1) {
      return chainableRows(entryRows);
    }
    return {
      from: () => ({
        innerJoin: () => ({
          where: async () => userNameRows,
        }),
      }),
    };
  };
};

/** The organization `buildContext` scopes a canary run to by default. */
const CANARY_ORGANIZATION_ID = toSafeId<"organization">("org_1");

/**
 * Extracted content reaches the handlers as a real per-org AES-GCM envelope,
 * so a seed is encrypted with the same key the handler decrypts with instead
 * of stubbing the cipher.
 */
const seedExtractedContent = async (seed: string) =>
  await encryptContent(CANARY_ORGANIZATION_ID, seed);

const buildContext = ({
  memberRole = "owner",
  organizationId = CANARY_ORGANIZATION_ID,
  tx = {},
  workspaceIds = ["00000000-0000-4000-8000-0000000a0001"],
}: {
  memberRole?: AuthorizedMcpRequestContext["memberRole"];
  organizationId?: string;
  tx?: unknown;
  workspaceIds?: readonly string[];
} = {}): AuthorizedMcpRequestContext => {
  const { safeDb, scopedDb } = createScopedDbMock(tx, {
    authorizedWorkspaceIds: workspaceIds,
  });
  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: workspaceIds.map((id) => toSafeId<"workspace">(id)),
    accessibleWorkspaceIdSet: new Set(workspaceIds),
    accessibleWorkspaceStatusById: new Map(
      workspaceIds.map((id) => [id, "active"]),
    ),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole,
    organizationId: toSafeId<"organization">(organizationId),
    recordAuditEvent: asTestRaw(mock(async () => undefined)),
    testDependencies: {
      readWithdrawnCopies: async () =>
        new WithdrawnCopyProjection([], "Withdrawn by publisher"),
      getSearchReader: () => asTestRaw({ search: searchProviderSearchMock }),
      // The canary is about tenant text leaving the pipeline. `search` also
      // asks the public corpus, whose hits carry no tenant text at all, so
      // both corpora answer an empty page here.
      searchDecisionsHandler: asTestRaw(
        mock(
          async () =>
            await Promise.resolve({
              hits: [],
              nextCursor: null,
              paginationOutcome: SEARCH_PAGINATION_COMPLETE,
            }),
        ),
      ),
      searchLegislationHandler: asTestRaw(
        mock(
          async () =>
            await Promise.resolve({
              items: [],
              nextCursor: null,
              paginationOutcome: SEARCH_PAGINATION_COMPLETE,
            }),
        ),
      ),
      readWorkspaceHandler: readWorkspaceHandlerMock,
      readOverviewHandler: readOverviewHandlerMock,
      readWorkspaceContactsHandler: readWorkspaceContactsHandlerMock,
      readWorkspaceMembersHandler: readWorkspaceMembersHandlerMock,
      describeStoredTemplate: describeStoredTemplateMock,
      templateDecideConditionsLogic: templateDecideConditionsLogicMock,
      loadOrgAIConfig: loadOrgAIConfigMock,
      loadManagedAIResidency: async () => "eu",
      // The corpus gate has its own tests; here the document is reachable.
      resolveAnnotationTarget: async () =>
        await Promise.resolve({
          status: "available" as const,
          readBlocks: async () =>
            await Promise.resolve({ type: "no-blocks" as const }),
          readTextPieces: async () =>
            await Promise.resolve({ type: "pieces" as const, pieces: [] }),
          resolveHeldAnchors: async () => await Promise.resolve(new Map()),
        }),
    },
    safeDb,
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
};

const parseResultText = (result: CallToolResult): string => {
  const item = result.content.at(0);
  if (!item || item.type !== "text") {
    throw new Error("Expected a text MCP response");
  }
  return item.text;
};

/** Runs a handler's response through the real anonymized egress pipeline. */
const finalize = async (
  context: AuthorizedMcpRequestContext,
  response: McpToolResponse,
) => await finalizeMcpEgress({ context, mode: "anonymized", response });

const expectNoSeedLeak = (
  result: CallToolResult,
  seeds: readonly string[],
): void => {
  const text = parseResultText(result);
  for (const seed of seeds) {
    expect(
      text,
      `Seed ${seed} leaked into the anonymized result`,
    ).not.toContain(seed);
  }
};

/** An error answer, or one without the seeded cell, holds no seed either. */
const expectReturnedCell = (result: CallToolResult, fieldId: string): void => {
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(parseResultText(result))).toMatchObject({
    version: { fields: [{ id: fieldId }] },
  });
};

/**
 * The precise, surgical replacement for a path-walker: every declared field
 * must have actually reached an `anonymizeTextFields` call, proving the
 * handler queued it for redaction rather than merely documenting it in
 * `textFields`. A seed missing here reproduces the Wave 1 class of bug
 * (declared, never pushed) without needing to resolve the declared path
 * string against the handler's real JSON shape.
 */
const expectSeedsQueuedForAnonymization = (seeds: readonly string[]): void => {
  expect(seeds.length).toBeGreaterThan(0);
  const queued = anonymizeTextFieldsMock.mock.calls.flatMap(
    (call) => call[0].fields,
  );
  for (const seed of seeds) {
    expect(queued, `Expected ${seed} to be queued for anonymization`).toContain(
      seed,
    );
  }
};

beforeEach(() => {
  anonymizeTextFieldsMock.mockClear();
  loadOrgAIConfigMock.mockClear();
  anonymizeTextFieldsMock.mockClear();
  searchProviderSearchMock.mockReset();
  searchProviderSearchMock.mockResolvedValue({
    hits: [],
    nextCursor: null,
    totalCount: 0,
  });
  readWorkspaceHandlerMock.mockReset();
  readOverviewHandlerMock.mockReset();
  readWorkspaceContactsHandlerMock.mockReset();
  readWorkspaceMembersHandlerMock.mockReset();
  describeStoredTemplateMock.mockReset();
  templateDecideConditionsLogicMock.mockReset();
  loadOrgAIConfigMock.mockClear();
});

afterAll(() => {
  mock.restore();
});

/** Tool names registered by the behavior cases below. */
const CANARY_COVERED_TOOL_NAMES = new Set<string>();

type CanaryTestCase<TToolName extends AnonymizingMcpToolName> = (
  name: string,
  run: (toolName: TToolName) => void | Promise<void>,
) => void;

const canaryTestsFor = <const TToolName extends AnonymizingMcpToolName>(
  toolName: TToolName,
): CanaryTestCase<TToolName> => {
  CANARY_COVERED_TOOL_NAMES.add(toolName);
  return (name, run) =>
    test(name, async () => {
      await run(toolName);
    });
};

describe("MCP anonymization canary corpus", () => {
  test("list_matters returns visible contacts with an overflow flag", async () => {
    readWorkspaceHandlerMock.mockResolvedValue({
      id: "00000000-0000-4000-8000-0000000a0001",
      name: "Fixture matter",
      reference: "REF-1",
      status: "active",
      client: null,
    });
    readOverviewHandlerMock.mockResolvedValue(
      Result.ok({
        entityCount: 0,
        documentCount: 0,
        taskCount: 0,
        recentEntities: [],
      }),
    );
    readWorkspaceMembersHandlerMock.mockResolvedValue([]);
    readWorkspaceContactsHandlerMock.mockResolvedValue(
      Result.ok({
        contacts: [
          {
            id: "wc_1",
            role: "witness",
            contact: {
              id: "00000000-0000-4000-8000-0000000c0001",
              type: "person",
              displayName: "Visible party",
            },
          },
        ],
        overflow: true,
      }),
    );

    const result = await mcpToolHandler(
      STELLA_TOOL_SET,
      "list_matters",
    )({
      args: {
        ids: ["00000000-0000-4000-8000-0000000a0001"],
        detail: "full",
      },
      context: buildContext({
        tx: { select: () => matterRows("Fixture matter") },
      }),
    });
    expect(result).toMatchObject({
      egress: "structured",
      payload: {
        matters: [
          {
            name: "Fixture matter",
            detail: {
              contacts: [
                { matterContactId: "wc_1", displayName: "Visible party" },
              ],
              contactsOverflow: true,
            },
          },
        ],
      },
    });
  });

  test("every anonymize-mode tool in the registry has a canary fixture", () => {
    const anonymizeToolNames = ANONYMIZED_MCP_TOOL_DEFINITIONS.filter(
      (tool) => tool.anonymized.exposure === "anonymize",
    ).map((tool) => tool.name);

    const missing = anonymizeToolNames.filter(
      (name) => !CANARY_COVERED_TOOL_NAMES.has(name),
    );

    expect(
      missing,
      "A tool joined the anonymized surface without a canary fixture in " +
        "egress-canary.test.ts. Add one before merging.",
    ).toEqual([]);
  });

  // --- compat: search / fetch -------------------------------------------

  const searchCanary = canaryTestsFor("search");

  searchCanary("compat search anonymizes result titles", async (tool) => {
    const titleSeed = mkSeed(tool, 0);
    searchProviderSearchMock.mockResolvedValue({
      hits: [
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          workspaceId: "00000000-0000-4000-8000-0000000a0001",
          title: titleSeed,
        },
      ],
      nextCursor: null,
      totalCount: 1,
    });
    const tx = {
      query: {
        organizationSettings: { findFirst: async () => undefined },
        extractedContent: {
          findMany: async () => [
            {
              entityId: "00000000-0000-4000-8000-0000000e0001",
              workspaceId: "00000000-0000-4000-8000-0000000a0001",
              extractedAt: new Date("2026-01-02T00:00:00.000Z"),
              sourceEntityVersionId: "ver_current",
              sourceFieldId: "field_1",
              sourceFileId: "file_current",
              sourceSha256Hex: "a".repeat(64),
              entity: {
                name: titleSeed,
                workspace: { status: "active" },
                versions: [{ id: "ver_current" }],
                currentVersion: {
                  createdAt: new Date("2026-01-01T00:00:00.000Z"),
                  deletedAt: null,
                  id: "ver_current",
                  fields: [
                    {
                      id: "field_1",
                      content: {
                        type: "file",
                        id: "file_current",
                        sha256Hex: "a".repeat(64),
                      },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      COMPAT_TOOL_SET,
      "search",
    )({
      args: { query: "q" },
      context,
    });
    const result = await finalize(context, response);

    expectNoSeedLeak(result, [titleSeed]);
    expectSeedsQueuedForAnonymization([titleSeed]);
  });

  const fetchCanary = canaryTestsFor("fetch");

  fetchCanary("compat fetch anonymizes title and text", async (tool) => {
    const titleSeed = mkSeed(tool, 0);
    const textSeed = mkSeed(tool, 1);
    const extracted = await seedExtractedContent(textSeed);
    const tx = {
      query: {
        entities: { findFirst: async () => null },
        extractedContent: {
          findMany: async () => [
            {
              charCount: textSeed.length,
              ciphertext: extracted.ciphertext,
              iv: extracted.iv,
              entityId: "00000000-0000-4000-8000-0000000e0001",
              workspaceId: "00000000-0000-4000-8000-0000000a0001",
              extractedAt: new Date("2026-01-02T00:00:00.000Z"),
              sourceEntityVersionId: "ver_current",
              sourceFieldId: "field_current",
              sourceFileId: "file_current",
              sourceSha256Hex: "a".repeat(64),
              entity: {
                name: titleSeed,
                workspace: { status: "active" },
                versions: [{ id: "ver_current" }],
                currentVersion: {
                  createdAt: new Date("2026-01-01T00:00:00.000Z"),
                  deletedAt: null,
                  id: "ver_current",
                  fields: [
                    {
                      id: "field_current",
                      content: {
                        type: "file",
                        id: "file_current",
                        sha256Hex: "a".repeat(64),
                      },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      COMPAT_TOOL_SET,
      "fetch",
    )({
      args: { id: "00000000-0000-4000-8000-0000000e0001" },
      context,
    });
    const result = await finalize(context, response);

    expectNoSeedLeak(result, [titleSeed, textSeed]);
    expectSeedsQueuedForAnonymization([titleSeed, textSeed]);
  });

  // --- stella-tools --------------------------------------------------------

  const mattersCanary = canaryTestsFor("list_matters");

  const listMattersCanaryCase = async (tool: "list_matters") => {
    const nameSeed = mkSeed(tool, 0);
    const tx = {
      select: () =>
        chainableRows([
          {
            id: "00000000-0000-4000-8000-0000000a0001",
            name: nameSeed,
            reference: "REF-1",
            status: "active",
            lastActivityAt: new Date("2026-01-01"),
            createdAt: new Date("2026-01-01"),
          },
        ]),
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      STELLA_TOOL_SET,
      "list_matters",
    )({
      args: {},
      context,
    });
    const result = await finalize(context, response);

    expectNoSeedLeak(result, [nameSeed]);
    expectSeedsQueuedForAnonymization([nameSeed]);
    // The id is the surface's intentional output (callers need the matter id
    // for follow-up tool calls), not a declared text field, so anonymized
    // mode must return it byte-for-byte — unlike `name`/`reference`, which
    // are declared text fields and come back redacted.
    expect(JSON.parse(parseResultText(result))).toEqual({
      matters: [
        {
          id: "00000000-0000-4000-8000-0000000a0001",
          name: "[ANON_0]",
          reference: "[ANON_1]",
          status: "active",
          lastActivityAt: "2026-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
  };
  mattersCanary(
    "list_matters (list mode) anonymizes matter names",
    listMattersCanaryCase,
  );

  mattersCanary(
    "list_matters (detail mode) anonymizes matter, overview, contacts, and members",
    async (tool) => {
      const matterNameSeed = mkSeed(tool, 1);
      const clientNameSeed = mkSeed(tool, 2);
      const recentNameSeed = mkSeed(tool, 3);
      const createdBySeed = mkSeed(tool, 4);
      const assignedToSeed = mkSeed(tool, 5);
      const contactDisplayNameSeed = mkSeed(tool, 6);
      const memberNameSeed = mkSeed(tool, 7);

      readWorkspaceHandlerMock.mockResolvedValue({
        id: "00000000-0000-4000-8000-0000000a0001",
        name: matterNameSeed,
        reference: "REF-1",
        status: "active",
        client: { displayName: clientNameSeed },
      });
      readOverviewHandlerMock.mockResolvedValue(
        Result.ok({
          entityCount: 1,
          documentCount: 1,
          taskCount: 0,
          recentEntities: [
            {
              entityId: "00000000-0000-4000-8000-0000000e0001",
              name: recentNameSeed,
              kind: "document",
              status: null,
              priority: null,
              dueDate: null,
              mimeType: null,
              fieldId: null,
              propertyId: null,
              pdfFileId: null,
              encrypted: false,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: null,
              createdBy: createdBySeed,
              createdByImage: null,
              createdByDeletedAt: null,
              assignedTo: assignedToSeed,
              assignedToImage: null,
              assignedToDeletedAt: null,
            },
          ],
        }),
      );
      readWorkspaceContactsHandlerMock.mockResolvedValue(
        Result.ok({
          contacts: [
            {
              id: "wc_1",
              role: "client",
              contact: {
                id: "00000000-0000-4000-8000-0000000c0001",
                type: "person",
                displayName: contactDisplayNameSeed,
              },
            },
          ],
          overflow: false,
        }),
      );
      readWorkspaceMembersHandlerMock.mockResolvedValue([
        {
          id: "wm_1",
          userId: "user_2",
          createdAt: new Date("2026-01-01"),
          user: {
            id: "user_2",
            name: memberNameSeed,
            email: "member@example.test",
            image: null,
          },
        },
      ]);

      const context = buildContext({
        tx: { select: () => matterRows(matterNameSeed) },
      });
      const response = await mcpToolHandler(
        STELLA_TOOL_SET,
        "list_matters",
      )({
        args: {
          ids: ["00000000-0000-4000-8000-0000000a0001"],
          detail: "full",
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [
        matterNameSeed,
        clientNameSeed,
        recentNameSeed,
        createdBySeed,
        assignedToSeed,
        contactDisplayNameSeed,
        memberNameSeed,
      ];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  const crossMatterSearchCanary = canaryTestsFor("search_across_matters");

  crossMatterSearchCanary(
    "search_across_matters anonymizes hit name, headline, and workspace name",
    async (tool) => {
      const nameSeed = mkSeed(tool, 0);
      const headlineSeed = mkSeed(tool, 1);
      const workspaceNameSeed = mkSeed(tool, 2);
      searchProviderSearchMock.mockResolvedValue({
        hits: [
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            workspaceId: "00000000-0000-4000-8000-0000000a0001",
            title: nameSeed,
            headline: headlineSeed,
            workspaceName: workspaceNameSeed,
            kind: "document",
          },
        ],
        nextCursor: null,
        totalCount: 1,
      });
      const context = buildContext();

      const response = await mcpToolHandler(
        STELLA_TOOL_SET,
        "search_across_matters",
      )({
        args: { query: "q" },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [nameSeed, headlineSeed, workspaceNameSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  const crossMatterReadCanary = canaryTestsFor("read_content_across_matters");

  crossMatterReadCanary(
    "read_content_across_matters anonymizes entity name and text",
    async (tool) => {
      const nameSeed = mkSeed(tool, 0);
      const textSeed = mkSeed(tool, 1);
      const extracted = await seedExtractedContent(textSeed);
      const tx = {
        query: {
          entities: {
            findFirst: async () => ({
              kind: "document",
              name: nameSeed,
              workspaceId: "00000000-0000-4000-8000-0000000a0001",
              extractedContent: {
                sourceEntityVersionId: "ver_current",
                sourceFieldId: "field_current",
                sourceFileId: "file_current",
                sourceSha256Hex: "a".repeat(64),
              },
              currentVersion: {
                createdAt: new Date("2026-01-01T00:00:00.000Z"),
                id: "ver_current",
                stamp: null,
                fields: [
                  {
                    id: "field_current",
                    content: {
                      type: "file",
                      id: "file_current",
                      mimeType: "application/pdf",
                      sha256Hex: "a".repeat(64),
                    },
                  },
                ],
              },
            }),
          },
          extractedContent: {
            findMany: async () => [
              {
                ciphertext: extracted.ciphertext,
                extractedAt: new Date("2026-01-02T00:00:00.000Z"),
                iv: extracted.iv,
                sourceEntityVersionId: "ver_current",
                sourceFieldId: "field_current",
                sourceFileId: "file_current",
                sourceSha256Hex: "a".repeat(64),
                entity: {
                  name: nameSeed,
                  workspace: { status: "active" },
                  versions: [{ id: "ver_current" }],
                  currentVersion: {
                    createdAt: new Date("2026-01-01T00:00:00.000Z"),
                    deletedAt: null,
                    id: "ver_current",
                    fields: [
                      {
                        id: "field_current",
                        content: {
                          type: "file",
                          id: "file_current",
                          sha256Hex: "a".repeat(64),
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
          entityVersions: {
            findFirst: async () => ({ id: "ver_current" }),
          },
        },
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        STELLA_TOOL_SET,
        "read_content_across_matters",
      )({
        args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
        context,
      });
      const result = await finalize(context, response);

      expectNoSeedLeak(result, [nameSeed, textSeed]);
      expectSeedsQueuedForAnonymization([nameSeed, textSeed]);
    },
  );

  const contactCanary = canaryTestsFor("read_contact");

  const readContactCanaryCase = async (tool: "read_contact") => {
    const displayNameSeed = mkSeed(tool, 0);
    const firstNameSeed = mkSeed(tool, 1);
    const lastNameSeed = mkSeed(tool, 2);
    const organizationNameSeed = mkSeed(tool, 3);
    const emailSeed = mkSeed(tool, 4);
    const phoneSeed = mkSeed(tool, 5);
    const externalIdSeed = mkSeed(tool, 6);
    const tx = {
      query: {
        contacts: {
          findFirst: async () => ({
            id: "00000000-0000-4000-8000-0000000c0001",
            type: "person",
            displayName: displayNameSeed,
            dateOfBirthYear: 1984,
            dateOfBirthMonth: 3,
            dateOfBirthDay: 12,
            nationalityCodes: ["JP"],
            firstName: firstNameSeed,
            lastName: lastNameSeed,
            organizationName: organizationNameSeed,
            emails: [{ label: "work", address: emailSeed }],
            phones: [{ label: "mobile", number: phoneSeed }],
            externalSource: "address-book",
            externalId: externalIdSeed,
          }),
        },
      },
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      STELLA_TOOL_SET,
      "read_contact",
    )({
      args: { contact_id: "00000000-0000-4000-8000-0000000c0001" },
      context,
    });
    const result = await finalize(context, response);

    const seeds = [
      displayNameSeed,
      firstNameSeed,
      lastNameSeed,
      organizationNameSeed,
      emailSeed,
      phoneSeed,
    ];
    expectNoSeedLeak(result, [...seeds, externalIdSeed]);
    expectSeedsQueuedForAnonymization(seeds);
    expect(result.structuredContent).toMatchObject({
      dateOfBirth: null,
      nationalityCodes: [],
      external: null,
    });
  };
  contactCanary(
    "read_contact anonymizes text and redacts structured personal fields",
    readContactCanaryCase,
  );

  // --- document-tools ------------------------------------------------------

  const documentsCanary = canaryTestsFor("list_documents");

  documentsCanary("list_documents anonymizes document names", async (tool) => {
    const nameSeed = mkSeed(tool, 0);
    const tx = {
      select: () =>
        chainableRows([
          {
            createdAt: "2026-01-01T00:00:00.000000",
            id: "doc_1",
            name: nameSeed,
            kind: "document",
            parentId: null,
          },
        ]),
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      DOCUMENT_TOOL_SET,
      "list_documents",
    )({
      args: { matter_id: "00000000-0000-4000-8000-0000000a0001" },
      context,
    });
    const result = await finalize(context, response);

    expectNoSeedLeak(result, [nameSeed]);
    expectSeedsQueuedForAnonymization([nameSeed]);
  });

  const documentCanary = canaryTestsFor("read_document");

  documentCanary(
    "read_document default/history anonymizes names, fields, and version labels",
    async (tool) => {
      const nameSeed = mkSeed(tool, 0);
      const fieldValueSeed = mkSeed(tool, 1);
      const versionLabelSeed = mkSeed(tool, 3);
      const versionDescriptionSeed = mkSeed(tool, 4);
      const tx = {
        query: {
          entities: {
            findFirst: async () => ({
              createdAt: new Date("2025-12-01T00:00:00.000Z"),
              workspaceId: "00000000-0000-4000-8000-0000000a0001",
              kind: "document",
              name: nameSeed,
              updatedAt: new Date("2026-01-01T00:00:00.000Z"),
              extractedContent: null,
              // readEntityByIdHandler reads the current version's fields via the
              // `currentVersion` relation (folded into one tombstone-safe query).
              currentVersion: {
                createdAt: new Date("2026-01-01T00:00:00.000Z"),
                id: "ver_current",
                stamp: null,
                fields: [
                  {
                    id: "field_1",
                    propertyId: "prop_1",
                    content: {
                      version: 1,
                      type: "text",
                      value: fieldValueSeed,
                    },
                  },
                ],
              },
              versions: [{ id: "ver_current" }],
            }),
          },
          documentProcessingRuns: { findMany: async () => [] },
          entityVersions: {
            findFirst: async () => ({ id: "ver_current" }),
          },
          extractedContent: { findFirst: async () => null },
          organizationSettings: {
            findFirst: async () => ({ documentProcessingMode: "off" }),
          },
          searchDocuments: {
            findFirst: async () => ({
              updatedAt: new Date("2026-01-02T00:00:00.000Z"),
            }),
          },
        },
        select: () =>
          chainableRows([
            {
              id: "ver_2",
              versionNumber: 2,
              stamp: null,
              label: versionLabelSeed,
              description: versionDescriptionSeed,
              createdAt: new Date("2026-01-01"),
            },
          ]),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        DOCUMENT_TOOL_SET,
        "read_document",
      )({
        args: {
          document_id: "00000000-0000-4000-8000-0000000e0001",
          include_versions: true,
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [
        nameSeed,
        fieldValueSeed,
        versionLabelSeed,
        versionDescriptionSeed,
      ];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  documentCanary(
    "read_document (specific version) anonymizes that version's field values",
    async (tool) => {
      const versionFieldValueSeed = mkSeed(tool, 2);
      const tx = {
        query: {
          entities: {
            findFirst: async () => ({
              workspaceId: "00000000-0000-4000-8000-0000000a0001",
              kind: "document",
              name: "Doc",
            }),
          },
          entityVersions: {
            // The version_id branch folds the version's fields into the
            // tombstone-checked version query via the `fields` relation.
            findFirst: async () => ({
              id: "00000000-0000-4000-8000-000000030001",
              versionNumber: 1,
              stamp: null,
              label: null,
              description: null,
              createdAt: new Date("2026-01-01"),
              fields: [
                {
                  id: "field_2",
                  propertyId: "prop_2",
                  content: {
                    version: 1,
                    type: "text",
                    value: versionFieldValueSeed,
                  },
                },
              ],
            }),
          },
        },
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        DOCUMENT_TOOL_SET,
        "read_document",
      )({
        args: {
          document_id: "00000000-0000-4000-8000-0000000e0001",
          version_id: "00000000-0000-4000-8000-000000030001",
        },
        context,
      });
      const result = await finalize(context, response);

      expectNoSeedLeak(result, [versionFieldValueSeed]);
      expectSeedsQueuedForAnonymization([versionFieldValueSeed]);
    },
  );

  /**
   * One cell of every column type, record state and record result, with all it
   * can hold; a new one, or a new part of one at any depth, does not compile
   * without a value here.
   */
  const cellsOfEveryType = (seed: () => string): FieldContent[] => {
    const provenance = () =>
      ({
        url: `https://example.com/${seed()}`,
        retrievedAt: "2026-01-01T00:00:00.000Z",
        sha256: "0".repeat(64),
        sourceDataAsOf: seed(),
      }) satisfies Filled<RecordProvenance>;
    const records = () => [{ name: seed(), count: 2 }, { name: seed() }];
    const results = {
      one: { kind: "one", record: { name: seed() } },
      many: { kind: "many", records: records(), selected: 0 },
      candidates: { kind: "candidates", records: records(), selected: 1 },
    } satisfies {
      [TKind in RecordResult["kind"]]: Filled<
        Extract<RecordResult, { kind: TKind }>
      >;
    };
    const states = {
      "input-needs-review": {
        status: "input-needs-review",
        input: { query: seed() },
        issues: [{ key: "query", code: "invalid", message: seed() }],
      },
      "not-found": {
        status: "not-found",
        input: { query: seed() },
        provenance: provenance(),
      },
      resolved: {
        status: "resolved",
        input: { query: seed() },
        provenance: provenance(),
        result: results.one,
      },
    } satisfies {
      [TStatus in RecordCellState["status"]]: Filled<
        Extract<RecordCellState, { status: TStatus }>
      >;
    };
    const recordCell = (state: RecordCellState): FieldContent => ({
      version: 1,
      type: "record",
      schemaVersion: 1,
      state,
    });
    const byType = {
      text: { version: 1, type: "text", value: seed() },
      "single-select": { version: 1, type: "single-select", value: seed() },
      "multi-select": {
        version: 1,
        type: "multi-select",
        value: [seed(), seed()],
      },
      clip: {
        version: 1,
        type: "clip",
        url: `https://example.com/${seed()}`,
        snippet: seed(),
        citation: seed(),
        jurisdiction: seed(),
        sourceType: seed(),
      },
      file: {
        version: 1,
        type: "file",
        id: "00000000-0000-4000-8000-0000000f0001",
        fileName: seed(),
        mimeType: "application/pdf",
        sizeBytes: 1,
        encrypted: false,
        sha256Hex: "0".repeat(64),
        pdfFileId: "00000000-0000-4000-8000-0000000f0002",
        pdfDerivative: {
          status: "failed",
          reason: "processing",
          conversionRefusal: { kind: "unsupported_field", fieldType: seed() },
        },
        thumbnailFileId: "00000000-0000-4000-8000-0000000f0003",
        placeholder: seed(),
        thumbnailDerivative: { status: "not-required" },
        scanWarnings: [seed()],
      },
      person: {
        version: 1,
        type: "person",
        userId: "user_2",
        name: seed(),
        image: `https://example.com/${seed()}.png`,
      },
      record: {
        version: 1,
        type: "record",
        schemaVersion: 1,
        state: states.resolved,
      },
      date: { version: 1, type: "date", value: seed() },
      int: { version: 1, type: "int", value: 1, currency: "EUR" },
      money: { version: 1, type: "money", amountCents: 1, currency: "EUR" },
      error: { version: 1, type: "error" },
      pending: { version: 1, type: "pending" },
      unsupported: { version: 1, type: "unsupported" },
    } satisfies {
      [TType in FieldContent["type"]]: Filled<
        Extract<FieldContent, { type: TType }>
      >;
    };
    return [
      ...Object.values(byType),
      recordCell(states["input-needs-review"]),
      recordCell(states["not-found"]),
      recordCell({ status: "resolved", result: results.many }),
      recordCell({ status: "resolved", result: results.candidates }),
    ];
  };

  for (const [index, { type }] of cellsOfEveryType(() => "").entries()) {
    documentCanary(
      `read_document leaves no text of a ${type} cell as written (${index})`,
      async (tool) => {
        const seeds: string[] = [];
        const content = cellsOfEveryType(() => {
          const next = mkSeed(tool, 100 + seeds.length);
          seeds.push(next);
          return next;
        })[index];
        const tx = {
          query: {
            entities: {
              findFirst: async () => ({
                workspaceId: "00000000-0000-4000-8000-0000000a0001",
                kind: "document",
                name: "Doc",
              }),
            },
            entityVersions: {
              findFirst: async () => ({
                id: "00000000-0000-4000-8000-000000030001",
                versionNumber: 1,
                stamp: null,
                label: null,
                description: null,
                createdAt: new Date("2026-01-01"),
                fields: [{ id: "field_1", propertyId: "prop_1", content }],
              }),
            },
          },
        };
        const context = buildContext({ tx });

        const response = await mcpToolHandler(
          DOCUMENT_TOOL_SET,
          "read_document",
        )({
          args: {
            document_id: "00000000-0000-4000-8000-0000000e0001",
            version_id: "00000000-0000-4000-8000-000000030001",
          },
          context,
        });
        const result = await finalize(context, response);

        expectReturnedCell(result, "field_1");
        expectNoSeedLeak(result, seeds);
      },
    );
  }

  // read_document's compare_with_version_id branch diffs two DOCX versions
  // loaded from S3 (loadEntityVersionDocxText -> buildLineDiffSegments).
  // Driving that for real needs an actual DOCX fixture and an S3 double,
  // which this corpus does not attempt (see the file-level blind-spot note).
  // This sub-case is exercised at the egress-plan level instead: the plan
  // shape below mirrors exactly what the diff branch builds
  // (`document-tools.ts`'s `handleReadDocumentTool`, compare branch).
  documentCanary(
    "read_document (diff, egress-plan level) anonymizes diff segment text",
    async (tool) => {
      const diffSeed = mkSeed(tool, 5);
      const diffSegment = { kind: "unchanged" as const, text: diffSeed };
      const payload = {
        entityId: "00000000-0000-4000-8000-0000000e0001",
        name: "Doc",
        diff: {
          baseVersionId: "ver_a",
          targetVersionId: "ver_b",
          segments: [diffSegment],
        },
      };
      const plan: McpEgressPlan = {
        egress: "structured",
        payload,
        textFields: [
          {
            apply: (value: string) => {
              diffSegment.text = value;
            },
            value: diffSeed,
            workspaceId: "00000000-0000-4000-8000-0000000a0001",
          },
        ],
      };
      const context = buildContext();

      const result = await finalizeMcpEgress({
        context,
        mode: "anonymized",
        response: plan,
      });

      expectNoSeedLeak(result, [diffSeed]);
      expectSeedsQueuedForAnonymization([diffSeed]);
    },
  );

  const propertiesCanary = canaryTestsFor("list_properties");

  propertiesCanary(
    "list_properties anonymizes property names",
    async (tool) => {
      const nameSeed = mkSeed(tool, 0);
      const tx = {
        select: () =>
          chainableRows([
            {
              createdAt: "2026-01-01T00:00:00.000000",
              id: "prop_1",
              name: nameSeed,
              content: { type: "text" },
              status: "active",
            },
          ]),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        DOCUMENT_TOOL_SET,
        "list_properties",
      )({
        args: { matter_id: "00000000-0000-4000-8000-0000000a0001" },
        context,
      });
      const result = await finalize(context, response);

      expectNoSeedLeak(result, [nameSeed]);
      expectSeedsQueuedForAnonymization([nameSeed]);
    },
  );

  // --- matter-tools --------------------------------------------------------

  const tasksCanary = canaryTestsFor("list_tasks");

  tasksCanary(
    "list_tasks (list mode) anonymizes task and matter names",
    async (tool) => {
      const nameSeed = mkSeed(tool, 0);
      const matterNameSeed = mkSeed(tool, 5);
      const matterReferenceSeed = mkSeed(tool, 6);
      const tx = {
        select: () =>
          chainableRows([
            {
              id: "00000000-0000-4000-8000-0000000b0001",
              name: nameSeed,
              status: "open",
              priority: "high",
              itemType: null,
              dueDate: null,
              matterId: "00000000-0000-4000-8000-0000000a0001",
              matterName: matterNameSeed,
              matterReference: matterReferenceSeed,
            },
          ]),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        MATTER_TOOL_SET,
        "list_tasks",
      )({
        args: {},
        context,
      });
      const result = await finalize(context, response);

      const seeds = [nameSeed, matterNameSeed, matterReferenceSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  tasksCanary(
    "list_tasks detail anonymizes names, locations, assignees, and linked entities",
    async (tool) => {
      const nameSeed = mkSeed(tool, 1);
      const locationSeed = mkSeed(tool, 2);
      const assigneeNameSeed = mkSeed(tool, 3);
      const linkedEntityNameSeed = mkSeed(tool, 4);
      const tx = {
        // The listed row the full read's `detail` is added to.
        select: () =>
          chainableRows([
            {
              id: "00000000-0000-4000-8000-0000000b0001",
              name: nameSeed,
              status: "open",
              priority: "high",
              itemType: null,
              dueDate: null,
              matterId: "00000000-0000-4000-8000-0000000a0001",
              matterName: "Fixture matter",
              matterReference: "REF-1",
            },
          ]),
        query: {
          entities: {
            findFirst: async () => ({
              id: "00000000-0000-4000-8000-0000000b0001",
              workspaceId: "00000000-0000-4000-8000-0000000a0001",
              kind: "task",
              name: nameSeed,
              status: "open",
              priority: "high",
              dueDate: null,
              startAt: null,
              endAt: null,
              location: locationSeed,
              agendaKind: null,
            }),
          },
          taskAssignees: {
            findMany: async () => [
              {
                role: "assignee",
                user: { id: "user_2", name: assigneeNameSeed },
              },
            ],
          },
          entityLinks: {
            findMany: async (input?: {
              where?: { sourceEntityId?: unknown; targetEntityId?: unknown };
            }) =>
              input?.where?.sourceEntityId === undefined
                ? []
                : [
                    {
                      id: "link_1",
                      linkType: "related",
                      sourceEntityId: "00000000-0000-4000-8000-0000000b0001",
                      targetEntityId: "doc_1",
                      sourceEntity: {
                        id: "00000000-0000-4000-8000-0000000b0001",
                        name: nameSeed,
                        kind: "task",
                      },
                      targetEntity: {
                        id: "doc_1",
                        name: linkedEntityNameSeed,
                        kind: "document",
                      },
                    },
                  ],
          },
        },
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        MATTER_TOOL_SET,
        "list_tasks",
      )({
        args: {
          ids: ["00000000-0000-4000-8000-0000000b0001"],
          detail: "full",
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [
        nameSeed,
        locationSeed,
        assigneeNameSeed,
        linkedEntityNameSeed,
      ];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  // --- template-tools ------------------------------------------------------

  const templatesCanary = canaryTestsFor("list_templates");

  templatesCanary(
    "list_templates (list mode) anonymizes name, usage guidance",
    async (tool) => {
      const nameSeed = mkSeed(tool, 0);
      const whenToUseSeed = mkSeed(tool, 1);
      const whenNotToUseSeed = mkSeed(tool, 2);
      const tx = {
        select: () =>
          chainableRows([
            {
              id: "00000000-0000-4000-8000-0000000d0001",
              name: nameSeed,
              fieldCount: 2,
              tags: [],
              whenToUse: whenToUseSeed,
              whenNotToUse: whenNotToUseSeed,
            },
          ]),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        TEMPLATE_TOOL_SET,
        "list_templates",
      )({
        args: {},
        context,
      });
      const result = await finalize(context, response);

      const seeds = [nameSeed, whenToUseSeed, whenNotToUseSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  templatesCanary(
    "list_templates detail anonymizes names and field metadata",
    async (tool) => {
      const nameSeed = mkSeed(tool, 3);
      const labelSeed = mkSeed(tool, 4);
      const hintSeed = mkSeed(tool, 5);
      const aiPromptSeed = mkSeed(tool, 6);
      const structural: string[] = [];
      const seed = () => {
        const next = mkSeed(tool, 100 + structural.length);
        structural.push(next);
        return next;
      };
      describeStoredTemplateMock.mockResolvedValue({
        name: nameSeed,
        fields: [
          {
            path: seed(),
            visibleWhen: seed(),
            label: labelSeed,
            inputType: "text",
            required: false,
            hint: hintSeed,
            options: null,
            formats: null,
            aiPrompt: aiPromptSeed,
            aiAdapt: false,
            optionsFrom: seed(),
            validation: { pattern: seed() },
            dateFormat: null,
            parts: null,
            format: null,
          },
          {
            path: "total",
            inputType: "text",
            required: false,
            formula: seed(),
          },
        ],
        arrays: [
          { path: seed(), itemFieldPaths: [seed()], itemAliases: [seed()] },
        ],
        conditions: [
          { path: seed(), kind: "rule", condition: seed() },
          { path: seed(), kind: "asked" },
        ],
        computed: [{ path: seed(), formula: seed() }],
      });
      const context = buildContext({
        tx: {
          // The listed row the full read's `detail` is added to.
          select: () =>
            chainableRows([
              {
                id: "00000000-0000-4000-8000-0000000d0001",
                name: nameSeed,
                fieldCount: 1,
                tags: [],
                whenToUse: null,
                whenNotToUse: null,
              },
            ]),
        },
      });

      const response = await mcpToolHandler(
        TEMPLATE_TOOL_SET,
        "list_templates",
      )({
        args: {
          ids: ["00000000-0000-4000-8000-0000000d0001"],
          detail: "full",
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [
        ...structural,
        nameSeed,
        labelSeed,
        hintSeed,
        aiPromptSeed,
      ];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  const previewConditionsCanary = canaryTestsFor("preview_template_conditions");

  previewConditionsCanary(
    "preview_template_conditions anonymizes each condition's label",
    async (tool) => {
      const decidedLabelSeed = mkSeed(tool, 0);
      const undecidedLabelSeed = mkSeed(tool, 1);
      templateDecideConditionsLogicMock.mockResolvedValue(
        Result.ok({
          conditions: [
            {
              path: "is_consumer",
              label: decidedLabelSeed,
              decision: {
                state: "decided",
                decidedBy: "decision_model",
                value: true,
                probability: 0.94,
                confidence: 0.88,
              },
            },
            {
              path: "has_arbitration",
              label: undecidedLabelSeed,
              decision: { state: "undecided", reason: "below-floor" },
            },
          ],
          model: "jev-1.13.0",
        }),
      );
      const context = buildContext();

      const response = await mcpToolHandler(
        TEMPLATE_TOOL_SET,
        "preview_template_conditions",
      )({
        args: {
          template_id: "00000000-0000-4000-8000-0000000d0001",
          values: {},
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [decidedLabelSeed, undecidedLabelSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  // --- billing-tools -------------------------------------------------------

  const timeEntriesCanary = canaryTestsFor("list_time_entries");

  timeEntriesCanary(
    "list_time_entries list anonymizes narratives and user names",
    async (tool) => {
      const narrativeSeed = mkSeed(tool, 0);
      const invoiceNarrativeSeed = mkSeed(tool, 1);
      const userNameSeed = mkSeed(tool, 2);
      const tx = {
        select: createEntriesAndUserNamesSelect({
          entryRows: [
            {
              id: "te_1",
              activityGroup: "client",
              entityId: "00000000-0000-4000-8000-0000000e0001",
              userId: "user_2",
              dateWorked: "2026-01-01",
              durationMinutes: 60,
              billedMinutes: 60,
              rateAtEntry: 100,
              currency: "EUR",
              narrative: narrativeSeed,
              invoiceNarrative: invoiceNarrativeSeed,
              billable: true,
              noCharge: false,
              status: "draft",
            },
          ],
          userNameRows: [{ id: "user_2", name: userNameSeed }],
        }),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        BILLING_TOOL_SET,
        "list_time_entries",
      )({
        args: { matter_id: "00000000-0000-4000-8000-0000000a0001" },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [narrativeSeed, invoiceNarrativeSeed, userNameSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  timeEntriesCanary(
    "list_time_entries detail anonymizes narratives and user names",
    async (tool) => {
      const narrativeSeed = mkSeed(tool, 3);
      const invoiceNarrativeSeed = mkSeed(tool, 4);
      const userNameSeed = mkSeed(tool, 5);
      const tx = {
        query: {
          timeEntries: {
            findFirst: async () => ({
              workspaceId: "00000000-0000-4000-8000-0000000a0001",
            }),
          },
        },
        select: createEntriesAndUserNamesSelect({
          entryRows: [
            {
              id: "00000000-0000-4000-8000-0000000f0002",
              activityGroup: "client",
              entityId: "00000000-0000-4000-8000-0000000e0001",
              userId: "user_3",
              dateWorked: "2026-01-01",
              durationMinutes: 30,
              billedMinutes: 30,
              rateAtEntry: 100,
              currency: "EUR",
              narrative: narrativeSeed,
              invoiceNarrative: invoiceNarrativeSeed,
              billable: true,
              noCharge: false,
              status: "draft",
            },
          ],
          userNameRows: [{ id: "user_3", name: userNameSeed }],
        }),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        BILLING_TOOL_SET,
        "list_time_entries",
      )({
        args: {
          ids: ["00000000-0000-4000-8000-0000000f0002"],
          detail: "full",
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [narrativeSeed, invoiceNarrativeSeed, userNameSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  const invoicesCanary = canaryTestsFor("list_invoices");

  const listInvoicesCanaryCase = async (tool: "list_invoices") => {
    const referenceSeed = mkSeed(tool, 0);
    const tx = {
      select: () =>
        chainableRows([
          invoiceListRowFixture({
            id: "inv_1",
            clientId: null,
            matterShare: 1000,
            invoiceNumber: null,
            documentType: "invoice",
            originalInvoiceId: null,
            reference: referenceSeed,
            status: "draft",
            invoiceDate: "2026-01-01",
            dueDate: "2026-02-01",
            currency: "EUR",
            totalAmount: 1000,
            paidAmount: 0,
            createdAtCursor: new Date("2026-01-01"),
          }),
        ]),
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      BILLING_TOOL_SET,
      "list_invoices",
    )({
      args: { matter_id: "00000000-0000-4000-8000-0000000a0001" },
      context,
    });
    expect(response).toMatchObject({
      egress: "structured",
      payload: {
        invoices: [expect.objectContaining({ invoiceNumber: null })],
      },
    });
    const result = await finalize(context, response);

    expectNoSeedLeak(result, [referenceSeed]);
    expectSeedsQueuedForAnonymization([referenceSeed]);
  };
  invoicesCanary(
    "list_invoices (list mode) anonymizes invoice reference",
    listInvoicesCanaryCase,
  );

  const invoiceDetailsCanaryCase = async (tool: "list_invoices") => {
    const referenceSeed = mkSeed(tool, 1);
    const notesSeed = mkSeed(tool, 2);
    const teNarrativeSeed = mkSeed(tool, 3);
    const teInvoiceNarrativeSeed = mkSeed(tool, 4);
    const teEntityNameSeed = mkSeed(tool, 5);
    const exDescriptionSeed = mkSeed(tool, 6);
    const exInvoiceDescriptionSeed = mkSeed(tool, 7);
    const exEntityNameSeed = mkSeed(tool, 8);
    const lineDescriptionSeed = mkSeed(tool, 9);
    const lineUnitSeed = mkSeed(tool, 10);
    const recordedDescriptionSeed = mkSeed(tool, 19);
    const recordedUnitSeed = mkSeed(tool, 20);
    const matterNameSeed = mkSeed(tool, 21);
    const buyerSeeds = {
      buyerName: mkSeed(tool, 11),
      buyerRegistrationId: mkSeed(tool, 12),
      buyerVatId: mkSeed(tool, 13),
      buyerAddressLine1: mkSeed(tool, 14),
      buyerAddressLine2: mkSeed(tool, 15),
      buyerCity: mkSeed(tool, 16),
      buyerPostalCode: mkSeed(tool, 17),
      buyerCountry: mkSeed(tool, 18),
    };
    const tx = {
      // The listed row the full read's `detail` is added to.
      select: () =>
        chainableRows([
          invoiceListRowFixture({
            id: "00000000-0000-4000-8000-000000020002",
            reference: referenceSeed,
          }),
        ]),
      query: {
        invoices: {
          findFirst: async () =>
            invoiceDetailRowFixture({
              id: toSafeId<"invoice">("00000000-0000-4000-8000-000000020002"),
              clientId: null,
              workspaceId: toSafeId<"workspace">(
                "00000000-0000-4000-8000-0000000a0001",
              ),
              invoiceNumber: null,
              documentType: "invoice",
              originalInvoiceId: null,
              reference: referenceSeed,
              status: "draft",
              invoiceDate: "2026-01-01",
              dueDate: "2026-02-01",
              currency: "EUR",
              totalAmount: cents(2000),
              netAmount: cents(100),
              vatAmount: cents(21),
              notes: notesSeed,
              taxableSupplyDate: "2026-01-01",
              sellerProfileId: null,
              ...buyerSeeds,
              paidAt: null,
              createdAt: new Date("2026-01-01"),
              updatedAt: new Date("2026-01-01"),
              payments: [],
              timeEntries: [
                {
                  id: toSafeId<"timeEntry">("te_1"),
                  workspaceId: toSafeId<"workspace">(
                    "00000000-0000-4000-8000-0000000a0001",
                  ),
                  workItemId: toSafeId<"entity">(
                    "00000000-0000-4000-8000-0000000e0001",
                  ),
                  workItemReference: null,
                  dateWorked: "2026-01-01",
                  billedMinutes: 60,
                  rateAtEntry: cents(100),
                  currency: "EUR",
                  narrative: teNarrativeSeed,
                  invoiceNarrative: teInvoiceNarrativeSeed,
                  status: BILLING_STATUS.BILLED,
                  noCharge: false,
                  invoiceAttachment: "charged",
                  workItem: {
                    id: toSafeId<"entity">(
                      "00000000-0000-4000-8000-0000000e0001",
                    ),
                    name: teEntityNameSeed,
                  },
                },
              ],
              expenses: [
                {
                  id: toSafeId<"expense">("ex_1"),
                  workspaceId: toSafeId<"workspace">(
                    "00000000-0000-4000-8000-0000000a0001",
                  ),
                  matterId: toSafeId<"entity">("entity_2"),
                  matterReference: null,
                  dateIncurred: "2026-01-01",
                  amount: cents(100),
                  currency: "EUR",
                  category: "travel",
                  description: exDescriptionSeed,
                  invoiceDescription: exInvoiceDescriptionSeed,
                  billable: true,
                  markup: 0,
                  matter: {
                    id: toSafeId<"entity">("entity_2"),
                    name: exEntityNameSeed,
                  },
                },
              ],
              lines: [
                {
                  id: toSafeId<"invoiceLine">("line_1"),
                  workspaceId: toSafeId<"workspace">(
                    "00000000-0000-4000-8000-0000000a0001",
                  ),
                  workspace: {
                    id: toSafeId<"workspace">(
                      "00000000-0000-4000-8000-0000000a0001",
                    ),
                    name: matterNameSeed,
                    color: null,
                  },
                  recordedDescription: recordedDescriptionSeed,
                  recordedQuantity: "1",
                  recordedUnit: recordedUnitSeed,
                  recordedUnitPrice: cents(100),
                  recordedNetAmount: cents(100),
                  position: 0,
                  description: lineDescriptionSeed,
                  quantity: "1.0000",
                  unit: lineUnitSeed,
                  unitPrice: cents(100),
                  vatRateBps: 2100,
                  vatTreatment: "domestic_vat",
                  exemptionReason: null,
                  billingPurpose: INVOICE_BILLING_PURPOSE.ORDINARY,
                  netAmount: cents(100),
                  vatAmount: cents(21),
                  grossAmount: cents(121),
                  source: "manual",
                  timeEntryId: null,
                  expenseId: null,
                  releasedAt: null,
                },
              ],
            }),
        },
      },
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      BILLING_TOOL_SET,
      "list_invoices",
    )({
      args: {
        ids: ["00000000-0000-4000-8000-000000020002"],
        detail: "full",
      },
      context,
    });
    expect(response).toMatchObject({
      egress: "structured",
      payload: {
        invoices: [
          { detail: expect.objectContaining({ invoiceNumber: null }) },
        ],
      },
    });
    const result = await finalize(context, response);

    const seeds = [
      referenceSeed,
      notesSeed,
      teNarrativeSeed,
      teInvoiceNarrativeSeed,
      teEntityNameSeed,
      exDescriptionSeed,
      exInvoiceDescriptionSeed,
      exEntityNameSeed,
      lineDescriptionSeed,
      lineUnitSeed,
      recordedDescriptionSeed,
      recordedUnitSeed,
      matterNameSeed,
      buyerSeeds.buyerName,
      buyerSeeds.buyerCountry,
    ];
    // The buyer's numbers and address are left out, not masked.
    expectNoSeedLeak(result, [...seeds, ...Object.values(buyerSeeds)]);
    expectSeedsQueuedForAnonymization(seeds);
  };
  invoicesCanary(
    "list_invoices detail anonymizes authored text in buyer details, lines, entries, and expenses",
    invoiceDetailsCanaryCase,
  );

  // --- reader-annotation-tools ------------------------------------------------

  const readerAnnotationsCanary = canaryTestsFor("list_reader_annotations");

  readerAnnotationsCanary(
    "list_reader_annotations anonymizes quotes, comment bodies and author names",
    async (tool) => {
      const quoteSeed = mkSeed(tool, 0);
      const secondQuoteSeed = mkSeed(tool, 1);
      const bodySeed = mkSeed(tool, 2);
      const authorSeed = mkSeed(tool, 3);
      const row = (index: number, quote: string, body: string | null) => ({
        id: `00000000-0000-4000-8000-0000000c000${String(index)}`,
        groupId: "00000000-0000-4000-8000-0000000c0009",
        kind: "comment",
        visibility: "shared",
        color: null,
        style: null,
        blockAnchorId: `p-${String(index)}`,
        startOffset: 0,
        endOffset: 5,
        quote,
        quotePrefix: "",
        quoteSuffix: "",
        body,
        createdAt: new Date("2026-01-01"),
        updatedAt: new Date("2026-01-01"),
        authorId: "user_2",
        authorName: authorSeed,
        authorImage: null,
        mine: false,
        createdAtCursor: "2026-01-01T00:00:00.000000Z",
      });
      const tx = {
        select: () =>
          chainableRows([
            row(1, quoteSeed, bodySeed),
            row(2, secondQuoteSeed, null),
          ]),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        READER_ANNOTATION_TOOL_SET,
        "list_reader_annotations",
      )({
        args: {
          target_type: "decision",
          target_id: "00000000-0000-4000-8000-0000000c0010",
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [quoteSeed, secondQuoteSeed, bodySeed, authorSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  // --- knowledge-tools -------------------------------------------------------

  const clausesCanary = canaryTestsFor("list_clauses");

  clausesCanary(
    "list_clauses (list mode) anonymizes clause and category title/description",
    async (tool) => {
      const clauseTitleSeed = mkSeed(tool, 0);
      const clauseDescriptionSeed = mkSeed(tool, 1);
      const categoryNameSeed = mkSeed(tool, 2);
      const categoryDescriptionSeed = mkSeed(tool, 3);
      const tx = {
        select: () =>
          chainableRows([
            {
              id: "c1",
              title: clauseTitleSeed,
              categoryId: null,
              language: "en",
              description: clauseDescriptionSeed,
              currentVersion: 1,
              createdAt: new Date("2026-01-01"),
              updatedAt: new Date("2026-01-01"),
            },
          ]),
        query: {
          clauseCategories: {
            findMany: async () => [
              {
                id: "cat_1",
                parentId: null,
                name: categoryNameSeed,
                description: categoryDescriptionSeed,
                sortOrder: 0,
                createdAt: new Date("2026-01-01"),
                updatedAt: new Date("2026-01-01"),
              },
            ],
          },
        },
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        KNOWLEDGE_TOOL_SET,
        "list_clauses",
      )({
        args: { include_categories: true },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [
        clauseTitleSeed,
        clauseDescriptionSeed,
        categoryNameSeed,
        categoryDescriptionSeed,
      ];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  /**
   * A paragraph with all it can hold; a new part does not compile without a
   * value here.
   */
  const wholeParagraph = (seed: () => string) =>
    ({
      text: seed(),
      style: seed(),
      level: 1,
      runs: [
        {
          text: seed(),
          bold: true,
          italic: false,
        } satisfies Required<ClauseRun>,
      ],
      isDirective: true,
      directiveKind: "if",
      directiveExpression: seed(),
      listKind: "bullet",
      numbering: { kind: "levelOnly", ilvl: 0 },
    }) satisfies Required<ClauseParagraph>;

  clausesCanary(
    "list_clauses detail anonymizes authored clause and variant text",
    async (tool) => {
      const titleSeed = mkSeed(tool, 4);
      const descriptionSeed = mkSeed(tool, 5);
      const usageNotesSeed = mkSeed(tool, 6);
      const variantLabelSeed = mkSeed(tool, 8);
      const metadataSeed = mkSeed(tool, 10);
      const paragraphSeeds: string[] = [];
      const seed = () => {
        const next = mkSeed(tool, 100 + paragraphSeeds.length);
        paragraphSeeds.push(next);
        return next;
      };
      const tx = {
        select: () => clauseRows(titleSeed, descriptionSeed),
        $count: async () => 0,
        query: {
          clauses: {
            findFirst: async () => ({
              id: "00000000-0000-4000-8000-0000000000c2",
              title: titleSeed,
              categoryId: null,
              description: descriptionSeed,
              usageNotes: usageNotesSeed,
              language: "en",
              body: [wholeParagraph(seed)],
              metadata: { notes: metadataSeed },
              currentVersion: 1,
              createdBy: "user_1",
              createdAt: new Date("2026-01-01"),
              updatedAt: new Date("2026-01-01"),
              variants: [
                {
                  id: "var_1",
                  label: variantLabelSeed,
                  body: [wholeParagraph(seed)],
                  sortOrder: 0,
                  createdAt: new Date("2026-01-01"),
                },
              ],
              versions: [],
            }),
          },
        },
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        KNOWLEDGE_TOOL_SET,
        "list_clauses",
      )({
        args: {
          ids: ["00000000-0000-4000-8000-0000000000c2"],
          detail: "full",
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [
        ...paragraphSeeds,
        titleSeed,
        descriptionSeed,
        usageNotesSeed,
        variantLabelSeed,
      ];
      expectNoSeedLeak(result, seeds);
      expectNoSeedLeak(result, [metadataSeed]);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  clausesCanary(
    "list_clauses (version detail) anonymizes the version body",
    async (tool) => {
      const seeds: string[] = [];
      const seed = () => {
        const next = mkSeed(tool, 100 + seeds.length);
        seeds.push(next);
        return next;
      };
      const tx = {
        select: () => clauseRows("Fixture clause", null),
        query: {
          clauses: {
            findFirst: async () => ({
              id: "00000000-0000-4000-8000-0000000000c2",
            }),
          },
          clauseVersions: {
            findFirst: async () => ({
              id: "00000000-0000-4000-8000-000000040001",
              version: 1,
              body: [wholeParagraph(seed)],
              createdAt: new Date("2026-01-01"),
            }),
          },
        },
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        KNOWLEDGE_TOOL_SET,
        "list_clauses",
      )({
        args: {
          ids: ["00000000-0000-4000-8000-0000000000c2"],
          detail: "full",
          version_id: "00000000-0000-4000-8000-000000040001",
        },
        context,
      });
      const result = await finalize(context, response);

      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  // Wave 4 precedent: `readClauseDetail` fails closed when a clause/variant
  // body does not structurally match `ClauseBody` (`isClauseBody`), instead
  // of pushing the raw value through. An empty array fails the `length > 0`
  // check in `isClauseBody`, the smallest input that trips the guard.
  test("list_clauses fails closed (no leak) when a clause body has an unrecognized format", async () => {
    const titleSeed = mkSeed("list_clauses_fail_closed", 0);
    const tx = {
      $count: async () => 0,
      query: {
        clauses: {
          findFirst: async () => ({
            id: "00000000-0000-4000-8000-0000000000c3",
            title: titleSeed,
            categoryId: null,
            description: null,
            usageNotes: null,
            language: "en",
            body: [],
            metadata: null,
            currentVersion: 1,
            createdBy: "user_1",
            createdAt: new Date("2026-01-01"),
            updatedAt: new Date("2026-01-01"),
            variants: [],
            versions: [],
          }),
        },
      },
    };
    const context = buildContext({ tx });

    const response = await mcpToolHandler(
      KNOWLEDGE_TOOL_SET,
      "list_clauses",
    )({
      args: {
        ids: ["00000000-0000-4000-8000-0000000000c3"],
        detail: "full",
      },
      context,
    });

    if (isMcpEgressPlan(response)) {
      throw new Error("Expected a finished error result, not an egress plan");
    }
    expect(response).toEqual({
      status: "error",
      error: {
        type: "structured",
        code: "validation_error",
        message: "Clause body has an unrecognized format",
        issues: [
          {
            path: "body",
            message: "Clause body has an unrecognized format",
            reason: "unrecognized",
          },
        ],
      },
    });
    // Belt-and-braces: the handler returned a finished error result (never
    // reaching finalizeMcpEgress), so the anonymizer must never have run.
    expect(anonymizeTextFieldsMock.mock.calls.length).toBe(0);
  });

  const playbooksCanary = canaryTestsFor("list_playbooks");

  playbooksCanary(
    "list_playbooks (list mode) anonymizes item name and description",
    async (tool) => {
      const nameSeed = mkSeed(tool, 0);
      const descriptionSeed = mkSeed(tool, 1);
      const tx = {
        select: () =>
          chainableRows([
            {
              id: "pb_1",
              name: nameSeed,
              description: descriptionSeed,
              createdAt: new Date("2026-01-01"),
              updatedAt: new Date("2026-01-01"),
            },
          ]),
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        KNOWLEDGE_TOOL_SET,
        "list_playbooks",
      )({
        args: {},
        context,
      });
      const result = await finalize(context, response);

      const seeds = [nameSeed, descriptionSeed];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  playbooksCanary(
    "list_playbooks (detail) anonymizes all authored position text",
    async (tool) => {
      const nameSeed = mkSeed(tool, 2);
      const descriptionSeed = mkSeed(tool, 3);
      const issueSeed = mkSeed(tool, 4);
      const questionSeed = mkSeed(tool, 5);
      const guidanceSeed = mkSeed(tool, 6);
      const acceptableRuleSeed = mkSeed(tool, 7);
      const idealSeed = mkSeed(tool, 8);
      const fallbackTextSeed = mkSeed(tool, 9);
      const fallbackLabelSeed = mkSeed(tool, 10);
      const notAcceptableRuleSeed = mkSeed(tool, 11);
      const derivedQuestionSeed = mkSeed(tool, 12);
      const rationaleSeed = mkSeed(tool, 13);
      const talkingPointSeed = mkSeed(tool, 14);
      const escalationSeed = mkSeed(tool, 15);
      const purposeSeed = mkSeed(tool, 16);
      const structural: string[] = [];
      const seed = () => {
        const next = mkSeed(tool, 100 + structural.length);
        structural.push(next);
        return next;
      };
      const select = () => ({
        version: 1,
        type: "single-select",
        options: [{ color: "gray", value: seed() }],
        fallback: seed(),
      });
      const tx = {
        // The listed row the full read's `detail` is added to.
        select: () =>
          chainableRows([
            {
              id: "00000000-0000-4000-8000-000000050002",
              name: nameSeed,
              description: descriptionSeed,
              status: "active",
              createdAt: new Date("2026-01-01"),
              updatedAt: new Date("2026-01-01"),
            },
          ]),
        query: {
          playbookDefinitions: {
            findFirst: async () => ({
              id: "00000000-0000-4000-8000-000000050002",
              name: nameSeed,
              description: descriptionSeed,
              scope: {
                documentTypeKey: seed(),
                perspective: seed(),
                trigger: seed(),
              },
              positions: {
                version: 3,
                items: [
                  // Graded, manual ask: exercises the manual question plus every
                  // tier text field (acceptable/not-acceptable rules, inline
                  // ideal language, and each fallback entry's text and label).
                  {
                    mode: "graded",
                    sourceId: "11111111-1111-4111-8111-111111111111",
                    issue: issueSeed,
                    severity: "high",
                    purpose: purposeSeed,
                    guidance: guidanceSeed,
                    negotiation: {
                      rationale: rationaleSeed,
                      talkingPoints: [talkingPointSeed],
                      escalation: escalationSeed,
                    },
                    enabled: true,
                    check: {
                      kind: "constraint",
                      condition: {
                        type: "group",
                        combinator: "and",
                        children: [
                          {
                            type: "compare",
                            op: "eq",
                            left: { type: "path", path: seed() },
                            right: { type: "literal", value: seed() },
                          },
                          {
                            type: "compare",
                            op: "eq",
                            left: { type: "formula", expr: seed() },
                            right: { type: "literal", value: [seed()] },
                          },
                          {
                            type: "predicate",
                            op: "contains",
                            operand: { type: "kind" },
                            value: seed(),
                          },
                          {
                            type: "predicate",
                            op: "in",
                            operand: { type: "kind" },
                            value: [seed(), seed()],
                          },
                        ],
                      },
                    },
                    ask: {
                      mode: "manual",
                      question: questionSeed,
                      content: select(),
                    },
                    standard: {
                      source: "tiers",
                      tiers: {
                        acceptable: {
                          rules: [
                            {
                              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                              text: acceptableRuleSeed,
                            },
                          ],
                          ideal: { source: "inline", text: idealSeed },
                        },
                        fallback: {
                          entries: [
                            {
                              id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                              text: fallbackTextSeed,
                              label: fallbackLabelSeed,
                            },
                          ],
                        },
                        notAcceptable: {
                          rules: [
                            {
                              id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                              text: notAcceptableRuleSeed,
                            },
                          ],
                        },
                      },
                    },
                  },
                  // Graded, auto ask: exercises the derived question redaction.
                  {
                    mode: "graded",
                    sourceId: "22222222-2222-4222-8222-222222222222",
                    issue: "issue-2",
                    severity: "low",
                    enabled: true,
                    ask: {
                      mode: "auto",
                      derived: {
                        question: derivedQuestionSeed,
                        content: select(),
                        rulesHash: "hash",
                      },
                    },
                    standard: {
                      source: "tiers",
                      tiers: {
                        acceptable: { rules: [] },
                        fallback: { entries: [] },
                        notAcceptable: { rules: [] },
                      },
                    },
                  },
                ],
              },
              createdAt: new Date("2026-01-01"),
              updatedAt: new Date("2026-01-01"),
            }),
          },
        },
      };
      const context = buildContext({ tx });

      const response = await mcpToolHandler(
        KNOWLEDGE_TOOL_SET,
        "list_playbooks",
      )({
        args: {
          ids: ["00000000-0000-4000-8000-000000050002"],
          detail: "full",
        },
        context,
      });
      const result = await finalize(context, response);

      const seeds = [
        ...structural,
        nameSeed,
        descriptionSeed,
        issueSeed,
        questionSeed,
        guidanceSeed,
        acceptableRuleSeed,
        idealSeed,
        fallbackTextSeed,
        fallbackLabelSeed,
        notAcceptableRuleSeed,
        derivedQuestionSeed,
        rationaleSeed,
        talkingPointSeed,
        escalationSeed,
        purposeSeed,
      ];
      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  canaryTestsFor("read_site_notes")(
    "read_site_notes anonymizes each note's step and text",
    async (tool) => {
      const seeds = [mkSeed(tool, 0), mkSeed(tool, 1)] as const;
      const context = buildContext();
      const response = await mcpToolHandler(
        SITE_NOTES_TOOL_SET,
        "read_site_notes",
      )({
        args: { url: "https://research.example.org/search" },
        context: {
          ...context,
          testDependencies: {
            ...context.testDependencies,
            readBrowserSiteNotes: async () =>
              await Promise.resolve(
                Result.ok([
                  {
                    id: toSafeId<"chatBrowserSiteNote">(
                      "01990000-0000-7000-8000-0000000000a1",
                    ),
                    kind: "works" as const,
                    step: seeds[0],
                    text: seeds[1],
                    confirmedAt: "2026-01-01T00:00:00.000Z",
                  },
                ]),
              ),
          },
        },
      });
      const result = await finalize(context, response);

      expectNoSeedLeak(result, seeds);
      expectSeedsQueuedForAnonymization(seeds);
    },
  );

  /**
   * A refusal with every part it can hold; a new part does not compile without
   * a value here.
   */
  const wholeRefusal = (seed: () => string) => {
    const issue = {
      path: "name",
      message: seed(),
      reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      code: "invalid",
    } as const satisfies Required<McpValidationIssue>;
    const attachment = {
      attachmentId: "file_1",
      fileName: seed(),
    } satisfies Required<McpErrorAttachment>;
    return {
      type: "structured",
      code: "validation_error",
      message: `No single match for ${seed()}`,
      hint: `Pass the id of ${seed()}`,
      issues: [issue],
      attachments: [attachment],
      legalAnswer: documentMiss("document_1"),
      retryable: false,
      retryAfterMs: 1,
      contactUrl: "https://stll.app/contact",
      requestId: "request_1",
    } as const satisfies Record<RefusalPart, unknown>;
  };

  test("a refusal's words leave under the same rules as an answer's", async () => {
    const seeds: string[] = [];
    const error = wholeRefusal(() => {
      const next = mkSeed("refusal", seeds.length);
      seeds.push(next);
      return next;
    });
    const written = structuredClone(error);
    const refusal = { status: "error", error } as const;

    const result = await finalize(buildContext(), refusal);

    expect(result.isError).toBe(true);
    expect(seeds.length).toBeGreaterThan(0);
    expectNoSeedLeak(result, seeds);
    const { type: _type, message: _message, hint: _hint, ...kept } = error;
    expect(JSON.parse(parseResultText(result))).toMatchObject({
      error: {
        ...kept,
        issues: [{ ...error.issues[0], message: expect.any(String) }],
        attachments: [{ attachmentId: "file_1", fileName: "File 1" }],
      },
    });
    // The handler's own result is not rewritten.
    expect(error).toEqual(written);
  });
});
