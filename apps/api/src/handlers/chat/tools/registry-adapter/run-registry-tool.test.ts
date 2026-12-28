import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import { createTestState } from "@stll/test-state";

import type { ScopedDb } from "@/api/db/safe-db";
import { env } from "@/api/env";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import type { TurnAppRead } from "@/api/handlers/chat/tools/show-app-tool";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { containsRawUuid, MASKED_CONTENT_ID } from "@/api/lib/chat/uuid-mask";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import type { McpToolHandler } from "@/api/mcp/tool-types";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

import { buildMcpContextFromChat } from "./mcp-chat-context";
import { READ_TOOL_REF_FIELD_MAP } from "./ref-field-map";
import { dehydrateInputRefs } from "./ref-mediation";
import { runRegistryReadTool } from "./run-registry-tool";

const testState = createTestState({ file: import.meta.path, config: env });

const WS_UUID = "0dc54d0c-10d7-501d-897e-e801dbd0998c";
const OTHER_WS_UUID = "4e919658-a448-5354-8e3a-e99911214d2c";
const DOCUMENT_UUID = "7a0c1e2f-3b4d-4c5e-8f6a-7b8c9d0e1f01";

/** A scopedDb whose select chain resolves to the seeded matter rows. */
const selectScopedDb =
  (rows: readonly unknown[]): ScopedDb =>
  async (run) => {
    const builder = {
      select: () => builder,
      from: () => builder,
      where: () => builder,
      orderBy: () => builder,
      limit: async () => rows,
    };
    return await run(transactionDouble(builder));
  };

/** One matter row, so a list read answers with a page rather than its
 *  empty-state guidance. */
const ONE_MATTER_ROW = {
  id: WS_UUID,
  name: "Acme",
  reference: "REF-1",
  status: "active",
  lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};

const buildContext = ({
  accessibleWorkspaceIds = [toSafeId<"workspace">(WS_UUID)],
  scopedDb = selectScopedDb([]),
}: {
  accessibleWorkspaceIds?: ReturnType<typeof toSafeId<"workspace">>[];
  scopedDb?: ScopedDb;
} = {}): AuthorizedMcpRequestContext =>
  authorizedMcpContextForTest(
    buildMcpContextFromChat({
      memberRole: sessionMemberRole("owner"),
      organizationId: toSafeId<"organization">("org_1"),
      safeDb: toSafeDbMock(scopedDb),
      scopedDb,
      toolWorkspaceIds: resolveToolWorkspaceIds({
        accessibleWorkspaceIds,
        pinnedIds: [],
      }),
      workspaceStatusById: new Map(
        accessibleWorkspaceIds.map((id) => [id, "active" as const]),
      ),
      userId: toSafeId<"user">("user_1"),
      userEmail: "standard@example.test",
    }),
  );

describe("runRegistryReadTool", () => {
  // Per test: the real capture path throttles identical errors to one event
  // per window, and installing clears that window state.
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
  });

  afterEach(() => {
    analytics.restore();
  });

  test("runs list_matters end-to-end: output UUIDs become refs, input ref dehydrates", async () => {
    const registry = createChatRefRegistry();
    const rows = [
      {
        id: WS_UUID,
        name: "Acme",
        reference: "REF-1",
        status: "active",
        lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ];

    const result = await runRegistryReadTool({
      args: {},
      context: buildContext({ scopedDb: selectScopedDb(rows) }),
      refRegistry: registry,
      toolName: "list_matters",
    });

    expect(Result.isError(result)).toBe(false);
    const payload = result.unwrap();
    // The matter's workspace UUID is replaced by its chat ref in the output.
    expect(payload).toMatchObject({
      matters: [{ id: "mat_1", name: "Acme", reference: "REF-1" }],
    });
    // The whole model-facing payload is free of raw UUIDs.
    expect(containsRawUuid(payload)).toBe(false);

    // A ref arg dehydrates back to its UUID before the handler sees it. The
    // registry already minted mat_1 while hydrating the output above.
    const dehydrated = dehydrateInputRefs({
      args: { ids: ["mat_1"] },
      refRegistry: registry,
      toolName: "list_matters",
    }).unwrap();
    expect(dehydrated.args["ids"]).toEqual([WS_UUID]);
  });

  // The model is the caller in chat, so a repaired input's note has to reach
  // it beside the payload, exactly as the MCP dispatch adds it.
  test("carries a repaired input's note beside the projected payload", async () => {
    const result = await runRegistryReadTool({
      args: { limit: 500 },
      context: buildContext({ scopedDb: selectScopedDb([ONE_MATTER_ROW]) }),
      refRegistry: createChatRefRegistry(),
      toolName: "list_matters",
    });

    const payload = result.unwrap();
    expect(payload).toMatchObject({
      matters: [{ id: "mat_1", name: "Acme" }],
      inputRead: [expect.stringContaining("100")],
    });
    expect(containsRawUuid(payload)).toBe(false);
  });

  test("adds no note when every input was already canonical", async () => {
    const result = await runRegistryReadTool({
      args: { limit: 10 },
      context: buildContext({ scopedDb: selectScopedDb([ONE_MATTER_ROW]) }),
      refRegistry: createChatRefRegistry(),
      toolName: "list_matters",
    });

    expect(result.unwrap()).not.toHaveProperty("inputRead");
  });

  test("an injected handler answers between production dehydration and projection", async () => {
    const registry = createChatRefRegistry();
    const rows = [
      {
        id: WS_UUID,
        name: "Acme",
        reference: "REF-1",
        status: "active",
        lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ];
    // Mints mat_1 the way a chat turn does: by listing matters first.
    await runRegistryReadTool({
      args: {},
      context: buildContext({ scopedDb: selectScopedDb(rows) }),
      refRegistry: registry,
      toolName: "list_matters",
    });

    const seen: Record<string, unknown>[] = [];
    const handler: McpToolHandler = ({ args }) => {
      seen.push(args);
      return {
        status: "success",
        data: {
          documents: [
            {
              id: DOCUMENT_UUID,
              name: "NDA.docx",
              kind: "document",
              parentId: null,
            },
          ],
          nextCursor: null,
        },
      };
    };
    const context = buildContext();

    const result = await runRegistryReadTool({
      args: { matter_id: "mat_1" },
      context,
      handler,
      refRegistry: registry,
      toolName: "list_documents",
    });

    // The ref was dehydrated before the handler saw the call...
    expect(seen).toEqual([{ matter_id: WS_UUID }]);
    // ...and the handler's ids were projected to refs after it.
    const payload = result.unwrap();
    expect(payload).toMatchObject({ documents: [{ id: "ent_1" }] });
    expect(containsRawUuid(payload)).toBe(false);

    // The handler's own argument parse still runs ahead of the injected
    // handler: the unknown key a model invents for a matter filter is refused
    // with the validation envelope, and the handler never runs.
    const refused = await runRegistryReadTool({
      args: { query: "NDA", matter_ids: ["mat_1"] },
      context,
      handler,
      refRegistry: registry,
      toolName: "search_across_matters",
    });
    expect(Result.isError(refused)).toBe(true);
    if (Result.isError(refused)) {
      expect(refused.error.kind).toBe("invalid-input");
      expect(refused.error.message).toContain("validation_error");
      expect(refused.error.message).toContain("matter_ids");
    }
    expect(seen).toHaveLength(1);
  });

  test("maps an isError registry result to a ChatToolError", async () => {
    const registry = createChatRefRegistry();
    // A ref to a workspace that is NOT in the accessible set: detail mode
    // rejects it as not-found/not-accessible before touching the DB.
    const matterRef = registry.toMatterRef(
      toSafeId<"workspace">(OTHER_WS_UUID),
    );

    const result = await runRegistryReadTool({
      args: { ids: [matterRef], detail: "full" },
      context: buildContext(),
      refRegistry: registry,
      toolName: "list_matters",
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.message).toContain("not accessible");
    }
  });

  test("masks a raw uuid that survives ref hydration at an undeclared path", async () => {
    const registry = createChatRefRegistry();
    // Doctored: `reference` is an ordinary free-text field the ref map never
    // mediates (it is not one of `list_matters`'s `outputRefs` or
    // `passthroughIdPaths`), but nothing stops it from holding a raw uuid.
    // The path-aware backstop must catch this survivor at its exact path even
    // though no per-field ref rule exists for it, and mask the id in place.
    const rows = [
      {
        id: WS_UUID,
        name: "Acme",
        reference: OTHER_WS_UUID,
        status: "active",
        lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ];

    const result = await runRegistryReadTool({
      args: {},
      context: buildContext({ scopedDb: selectScopedDb(rows) }),
      refRegistry: registry,
      toolName: "list_matters",
    });

    const payload = result.unwrap();
    expect(payload).toMatchObject({
      matters: [
        {
          id: "mat_1",
          name: "Acme",
          reference: MASKED_CONTENT_ID,
          status: "active",
        },
      ],
    });
    expect(containsRawUuid(payload)).toBe(false);
    // Telemetry carries the offending path so the survivor is traceable, but
    // never the leaked value itself.
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        defect: "unmapped_id",
        "error.class": "ToolOutputContractDegradedError",
        paths: "matters[].reference",
        source: "run-registry-tool",
        toolName: "list_matters",
      },
    ]);
    expect(JSON.stringify(analytics.exceptions())).not.toContain(OTHER_WS_UUID);
  });

  // A scopedDb whose relational query double serves read_document's two
  // entity reads (workspace resolution, then the current-version load) from
  // one superset row, mirroring the contract corpus' fixture style.
  const readDocumentScopedDb = (fieldRows: readonly unknown[]): ScopedDb => {
    const tx = {
      query: {
        entities: {
          findFirst: async () => ({
            createdAt: new Date("2025-12-01T00:00:00.000Z"),
            workspaceId: WS_UUID,
            kind: "document",
            name: "NDA draft",
            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
            extractedContent: null,
            currentVersion: {
              id: "version-1",
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
              fields: fieldRows,
            },
            versions: [{ id: "version-1" }],
          }),
        },
        documentProcessingRuns: {
          findFirst: async () => undefined,
          findMany: async () => [],
        },
        entityVersions: { findFirst: async () => ({ id: "version-1" }) },
        extractedContent: { findFirst: async () => null },
        organizationSettings: {
          findFirst: async () => ({ documentProcessingMode: "off" }),
        },
        searchDocuments: { findFirst: async () => undefined },
      },
    };
    return async (run) => await run(transactionDouble(tx));
  };

  const FIELD_UUID = "37286c24-6145-572e-ad27-15a1d4454d59";
  const PROPERTY_UUID = "6111c8e9-1404-5b6f-8a9a-0e3a93e8179a";
  const ENTITY_UUID = "c09ec856-d945-5ecc-82e3-bb5382165f34";

  test("strict projection parse strips an undeclared handler field before it can flow", async () => {
    const registry = createChatRefRegistry();
    const entityRef = registry.toEntityRef({
      entityId: toSafeId<"entity">(ENTITY_UUID),
      workspaceId: toSafeId<"workspace">(WS_UUID),
    });
    // Doctored field row: `extractorRunId` is a handler field nobody
    // classified in the projection schema, carrying a UUID. Unlike the
    // runtime backstop (which only fires on UUID-shaped values), the strict
    // parse removes the undeclared KEY itself, so the class is closed even
    // for payload slots that happen to be null or non-UUID today; the call
    // succeeds without it and the defect is reported.
    const result = await runRegistryReadTool({
      args: { document_id: entityRef },
      context: buildContext({
        scopedDb: readDocumentScopedDb([
          {
            id: FIELD_UUID,
            propertyId: PROPERTY_UUID,
            content: { version: 1, type: "text", value: "Body text" },
            extractorRunId: OTHER_WS_UUID,
          },
        ]),
      }),
      refRegistry: registry,
      toolName: "read_document",
    });

    expect(Result.isOk(result)).toBe(true);
    const serialized = JSON.stringify(result.unwrap());
    expect(serialized).not.toContain("extractorRunId");
    expect(serialized).not.toContain(OTHER_WS_UUID);
    expect(serialized).toContain("Body text");
    // Telemetry carries the offending path(s), never the stripped value.
    const [exception] = analytics.exceptions();
    expect(exception?.properties).toMatchObject({
      defect: "undeclared_fields",
      "error.class": "ToolOutputContractDegradedError",
      paths: "fields[].extractorRunId",
      source: "run-registry-tool",
      toolName: "read_document",
    });
    expect(JSON.stringify(analytics.exceptions())).not.toContain(OTHER_WS_UUID);
  });

  test("file-content plumbing UUIDs are stripped from the projected payload", async () => {
    const registry = createChatRefRegistry();
    const entityRef = registry.toEntityRef({
      entityId: toSafeId<"entity">(ENTITY_UUID),
      workspaceId: toSafeId<"workspace">(WS_UUID),
    });
    // The second prod backstop trip: a file field's `content.id`/
    // `content.pdfFileId` UUIDs. The projection schema declares them as
    // stripped, so the call succeeds and the plumbing never reaches the model.
    const result = await runRegistryReadTool({
      args: { document_id: entityRef },
      context: buildContext({
        scopedDb: readDocumentScopedDb([
          {
            id: FIELD_UUID,
            propertyId: PROPERTY_UUID,
            content: {
              version: 1,
              type: "file",
              id: OTHER_WS_UUID,
              fileName: "nda.docx",
              mimeType:
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              sizeBytes: 1234,
              encrypted: false,
              sha256Hex: "a".repeat(64),
              pdfFileId: OTHER_WS_UUID,
              pdfDerivative: { status: "ready" },
              thumbnailFileId: null,
            },
          },
        ]),
      }),
      refRegistry: registry,
      toolName: "read_document",
    });

    expect(Result.isError(result)).toBe(false);
    expect(result.unwrap()).toEqual({
      citationsStatus: "not_indexed",
      contentState: {
        source: "direct_docx",
        sourceVersionId: "version-1",
        status: "ready",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      documentId: entityRef,
      kind: "document",
      name: "NDA draft",
      fields: [
        {
          // Field-row handle: declared passthrough, survives verbatim.
          id: FIELD_UUID,
          propertyId: "prop_1",
          content: {
            version: 1,
            type: "file",
            fileName: "nda.docx",
            mimeType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            sizeBytes: 1234,
            encrypted: false,
          },
        },
      ],
      searchIndexState: {
        sourceVersionId: "version-1",
        status: "pending",
      },
    });
  });

  for (const definition of DEFAULT_MCP_TOOL_DEFINITIONS) {
    if (definition.access !== "read") {
      continue;
    }
    if (READ_TOOL_REF_FIELD_MAP[definition.name].chatProjectable) {
      continue;
    }
    const toolName = definition.name;
    test(`refuses ${toolName} kept off the chat surface`, async () => {
      const result = await runRegistryReadTool({
        args: {},
        context: buildContext(),
        refRegistry: createChatRefRegistry(),
        toolName,
      });

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain("not available in chat");
        expect(result.error.kind).toBe("unavailable");
      }
    });
  }

  test("classifies a structured registry error envelope by its code", async () => {
    const registry = createChatRefRegistry();
    // Detail mode for an inaccessible workspace returns the handler's own
    // structured not_found envelope, which must classify as `not-found`
    // rather than the blocking `server-defect`.
    const matterRef = registry.toMatterRef(
      toSafeId<"workspace">(OTHER_WS_UUID),
    );

    const result = await runRegistryReadTool({
      args: { ids: [matterRef], detail: "full" },
      context: buildContext(),
      refRegistry: registry,
      toolName: "list_matters",
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.kind).toBe("not-found");
    }
  });

  test("keeps a read a chat app presents, with the MCP result, and names it", async () => {
    testState.setConfig("FEATURE_PUBLIC_LAW", true);
    {
      const kept: TurnAppRead[] = [];
      const answer = {
        tracking: "partly_tracked",
        linkedOnlyByEcli: [],
        doctrineAvailability: "unavailable",
        appealReviews: noDecisionReviewFound(),
        decisionId: DOCUMENT_UUID,
        direction: "cites",
        nextCursor: null,
        citations: [],
      } as const;
      const handler: McpToolHandler = () => ({
        status: "success",
        data: answer,
      });
      const result = await runRegistryReadTool({
        args: { decision_id: DOCUMENT_UUID, direction: "cites" },
        context: buildContext(),
        refRegistry: createChatRefRegistry(),
        toolName: "read_case_law_citations",
        handler,
        recordAppRead: (read) => {
          kept.push(read);
          return "app_1";
        },
      });
      expect(result.unwrap()).toMatchObject({
        direction: "cites",
        appId: "app_1",
      });
      expect(kept).toHaveLength(1);
      expect(kept.at(0)).toMatchObject({
        toolName: "read_case_law_citations",
        call: {
          input: { decision_id: DOCUMENT_UUID, direction: "cites" },
          result: { structuredContent: { decisionId: DOCUMENT_UUID } },
        },
      });
    }
  });

  test("keeps no read no chat app presents", async () => {
    const kept: TurnAppRead[] = [];
    const result = await runRegistryReadTool({
      args: {},
      context: buildContext({ scopedDb: selectScopedDb([ONE_MATTER_ROW]) }),
      refRegistry: createChatRefRegistry(),
      toolName: "list_matters",
      recordAppRead: (read) => {
        kept.push(read);
        return "app_1";
      },
    });
    expect(result.unwrap()).not.toHaveProperty("appId");
    expect(kept).toEqual([]);
  });
});
