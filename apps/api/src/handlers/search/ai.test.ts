import { Result } from "better-result";
import { SQL } from "bun";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { RESOURCE_TYPE, resourceRef, toResourceName } from "@stll/api-contract";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import {
  createSearchSummaryChatThread,
  loadMatterSearchContexts,
  refineSearchOutputSchema,
  searchSummaryChatBodySchema,
  searchSummaryOutputSchema,
  summarizeSearchBodySchema,
  validateSearchQueryWithPostgres,
} from "@/api/handlers/search/ai";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { ArtefactProvenanceDecodeError } from "@/api/lib/chat/artefact-provenance";
import { toJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { clearRootDbMocks } from "@/api/tests/helpers/mock-root-db";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const searchGlobalMock = mock();
const flushSearchRepairsMock = mock(async () => ({ failed: 0, repaired: 0 }));

beforeEach(() => {
  noopAuditRecorder.mockClear();
  flushSearchRepairsMock.mockClear();
  searchGlobalMock.mockReset();
  flushSearchRepairsMock.mockClear();
  clearRootDbMocks();
});

const ON_COMPUTER: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const emptySearchSummaryFilters = () => ({
  editedByUserIds: [],
  mimeTypes: [],
  sendMode: CHAT_SEND_MODE.rawOverride,
  types: [],
  workspaceIds: [],
});

const noopAuditRecorder = mock(async () => {});

const selectSearchDocumentsMock = (
  rows: readonly {
    workspaceId: SafeId<"workspace">;
    entityId: SafeId<"entity">;
    searchableText: string;
  }[],
) =>
  mock(() => ({
    from: mock(() => ({
      where: mock(() => ({
        limit: mock(async () => await Promise.resolve([...rows])),
      })),
    })),
  }));

const entitySearchIdentity = (entityId: string) => {
  const resource = resourceRef({
    type: RESOURCE_TYPE.ENTITY,
    id: toSafeId<"entity">(entityId),
  });
  return {
    id: `entity:${entityId}`,
    resource,
    resourceName: toResourceName(resource),
  };
};

describe.each([
  { name: "summary", schema: summarizeSearchBodySchema },
  { name: "summary chat", schema: searchSummaryChatBodySchema },
])("$name MIME filters", ({ schema }) => {
  const body = {
    ...emptySearchSummaryFilters(),
    query: "motion",
    title: "Search summary",
    summary: "Relevant documents.",
    citations: [],
  };

  test("accepts 64 MIME filters without changing their order or duplicates", () => {
    const mimeTypes = Array.from({ length: 64 }, (_, index) =>
      index % 2 === 0 ? "application/pdf" : "text/plain",
    );
    const parsed = v.parse(schema, { ...body, mimeTypes });
    expect(parsed.mimeTypes).toEqual(mimeTypes);
  });

  test("rejects 65 MIME filters", () => {
    const parsed = v.safeParse(schema, {
      ...body,
      mimeTypes: Array.from({ length: 65 }, () => "application/pdf"),
    });
    expect(parsed.success).toBe(false);
  });

  test("retains empty-filter and MIME item validation", () => {
    expect(v.safeParse(schema, body).success).toBe(true);
    expect(v.safeParse(schema, { ...body, mimeTypes: [""] }).success).toBe(
      false,
    );
    expect(
      v.safeParse(schema, { ...body, mimeTypes: ["x".repeat(128)] }).success,
    ).toBe(true);
    expect(
      v.safeParse(schema, { ...body, mimeTypes: ["x".repeat(129)] }).success,
    ).toBe(false);
  });
});

describe("search AI output schemas", () => {
  test("convert to JSON Schema for structured model output", async () => {
    expect(() => toJsonSchema(refineSearchOutputSchema)).not.toThrow();
    expect(() => toJsonSchema(searchSummaryOutputSchema)).not.toThrow();
  });
});

describe("search summary chat", () => {
  test("stores global summary chat thread when a workspace filter is set", async () => {
    const organizationId = toSafeId<"organization">("org_1");
    const workspaceId = toSafeId<"workspace">("ws_1");
    const insertedValues: unknown[] = [];
    const tx = {
      query: {
        workspaces: {
          findMany: mock(async () => [{ id: workspaceId }]),
        },
      },
      insert: mock((_table: unknown) => ({
        values: mock(async (values: unknown) => {
          insertedValues.push(values);
        }),
      })),
      select: selectSearchDocumentsMock([
        {
          workspaceId,
          entityId: toSafeId<"entity">("entity_1"),
          searchableText: "Document content",
        },
      ]),
    };
    const { safeDb, scopedDb } = createScopedDbMock(tx);

    searchGlobalMock.mockResolvedValueOnce(
      Result.ok({
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
        hits: [
          {
            ...entitySearchIdentity("entity_1"),
            entityId: "entity_1",
            headline: null,
            lastEditedByImage: null,
            lastEditedByName: null,
            mimeType: "application/pdf",
            title: "Motion.pdf",
            type: "document",
            updatedAt: "2026-04-30T08:00:00.000Z",
            workspaceId,
            workspaceName: "Motion matter",
          },
        ],
        nextCursor: null,
        chatCoverage: "complete",
        totalCount: 1,
      }),
    );

    const result = await createSearchSummaryChatThread({
      runTarget: ON_COMPUTER,
      accessibleWorkspaceIds: [workspaceId],
      grantedScopes: undefined,
      body: {
        ...emptySearchSummaryFilters(),
        citations: [{ number: 1 }],
        limit: 1,
        query: "motion",
        summary: "Relevant document [1].",
        title: "Search summary",
        workspaceIds: [workspaceId],
      },
      organizationId,
      safeDb,
      search: searchGlobalMock,
      flushSearchRepairs: flushSearchRepairsMock,
      scopedDb,
      userId: toSafeId<"user">("user_1"),
      recordAuditEvent: noopAuditRecorder,
    });

    expect(result).toHaveProperty("threadId");
    expect(insertedValues.at(0)).toMatchObject({
      workspaceId: null,
      // The chat goes on where a new chat would have started.
      chatLocalRunTarget: ON_COMPUTER,
      // Regression: the data scope must include the contributing
      // workspace so the thread becomes invisible (RLS) the moment
      // the user loses access to it. An empty array would leak the
      // stored summary back via the global chat list.
      dataWorkspaceIds: [workspaceId],
    });
    expect(insertedValues.at(1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memoryExtractionEligible: false,
          role: "user",
          workspaceId: null,
        }),
        expect.objectContaining({
          memoryExtractionEligible: false,
          role: "assistant",
          workspaceId: null,
        }),
      ]),
    );
  });

  test("does not let chat hits consume the summary search limit", async () => {
    const organizationId = toSafeId<"organization">("org_1");
    const workspaceId = toSafeId<"workspace">("ws_1");
    const tx = {
      query: {
        workspaces: {
          findMany: mock(async () => [{ id: workspaceId }]),
        },
      },
      insert: mock((_table: unknown) => ({
        values: mock(async (_values: unknown) => {}),
      })),
      select: selectSearchDocumentsMock([
        {
          workspaceId,
          entityId: toSafeId<"entity">("entity_1"),
          searchableText: "Document content",
        },
      ]),
    };
    const { safeDb, scopedDb } = createScopedDbMock(tx);

    searchGlobalMock.mockResolvedValueOnce(
      Result.ok({
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
        hits: [
          {
            ...entitySearchIdentity("entity_1"),
            entityId: "entity_1",
            headline: null,
            lastEditedByImage: null,
            lastEditedByName: null,
            mimeType: "application/pdf",
            title: "Motion.pdf",
            type: "document",
            updatedAt: "2026-04-30T08:00:00.000Z",
            workspaceId,
            workspaceName: "Motion matter",
          },
        ],
        nextCursor: null,
        chatCoverage: "complete",
        totalCount: 1,
      }),
    );

    await createSearchSummaryChatThread({
      runTarget: CHAT_CLOUD_RUN_TARGET,
      accessibleWorkspaceIds: [workspaceId],
      grantedScopes: undefined,
      body: {
        ...emptySearchSummaryFilters(),
        citations: [{ number: 1 }],
        limit: 1,
        query: "motion",
        summary: "Relevant document [1].",
        title: "Search summary",
        types: ["chat", "document"],
        mimeTypes: ["application/pdf", "text/plain", "application/pdf"],
        workspaceIds: [workspaceId],
      },
      organizationId,
      safeDb,
      search: searchGlobalMock,
      flushSearchRepairs: flushSearchRepairsMock,
      scopedDb,
      userId: toSafeId<"user">("user_1"),
      recordAuditEvent: noopAuditRecorder,
    });

    const call = searchGlobalMock.mock.calls.at(0)?.[0];
    expect(call).toMatchObject({
      types: ["document"],
      mimeTypes: ["application/pdf", "text/plain", "application/pdf"],
      selectedWorkspaceIds: [workspaceId],
      editedByUserIds: [],
    });
  });

  test("stores global summary chat thread for unfiltered summary chats", async () => {
    const organizationId = toSafeId<"organization">("org_1");
    const workspaceId = toSafeId<"workspace">("ws_1");
    const insertedValues: unknown[] = [];
    const tx = {
      query: { workspaces: {} },
      insert: mock((_table: unknown) => ({
        values: mock(async (values: unknown) => {
          insertedValues.push(values);
        }),
      })),
      select: selectSearchDocumentsMock([
        {
          workspaceId,
          entityId: toSafeId<"entity">("entity_1"),
          searchableText: "Document content",
        },
      ]),
    };
    const { safeDb, scopedDb } = createScopedDbMock(tx);

    searchGlobalMock.mockResolvedValueOnce(
      Result.ok({
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
        hits: [
          {
            ...entitySearchIdentity("entity_1"),
            entityId: "entity_1",
            headline: null,
            lastEditedByImage: null,
            lastEditedByName: null,
            mimeType: "application/pdf",
            title: "Motion.pdf",
            type: "document",
            updatedAt: "2026-04-30T08:00:00.000Z",
            workspaceId,
            workspaceName: "Motion matter",
          },
        ],
        nextCursor: null,
        chatCoverage: "complete",
        totalCount: 1,
      }),
    );

    const result = await createSearchSummaryChatThread({
      runTarget: CHAT_CLOUD_RUN_TARGET,
      accessibleWorkspaceIds: [workspaceId],
      grantedScopes: undefined,
      body: {
        ...emptySearchSummaryFilters(),
        citations: [{ number: 1 }],
        limit: 1,
        query: "motion",
        summary: "Relevant document [1].",
        title: "Search summary",
      },
      organizationId,
      safeDb,
      search: searchGlobalMock,
      flushSearchRepairs: flushSearchRepairsMock,
      scopedDb,
      userId: toSafeId<"user">("user_1"),
      recordAuditEvent: noopAuditRecorder,
    });

    expect(result).toHaveProperty("threadId");
    expect(insertedValues.at(0)).toMatchObject({
      workspaceId: null,
      // Even without an explicit workspace filter, the data scope
      // must reflect the workspace of every embedded hit. Otherwise
      // a user who loses access to a hit's workspace would still
      // see the stored summary.
      dataWorkspaceIds: [workspaceId],
    });
    expect(insertedValues.at(1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "user", workspaceId: null }),
        expect.objectContaining({ role: "assistant", workspaceId: null }),
      ]),
    );
  });

  test("stores global summary chat thread when hits span multiple workspaces", async () => {
    const organizationId = toSafeId<"organization">("org_1");
    const firstWorkspaceId = toSafeId<"workspace">("ws_1");
    const secondWorkspaceId = toSafeId<"workspace">("ws_2");
    const insertedValues: unknown[] = [];
    const insertMock = mock((_table: unknown) => ({
      values: mock(async (values: unknown) => {
        insertedValues.push(values);
      }),
    }));
    const tx = {
      query: { workspaces: {} },
      insert: insertMock,
      select: selectSearchDocumentsMock([
        {
          workspaceId: firstWorkspaceId,
          entityId: toSafeId<"entity">("entity_1"),
          searchableText: "Document content",
        },
        {
          workspaceId: secondWorkspaceId,
          entityId: toSafeId<"entity">("entity_2"),
          searchableText: "Document content",
        },
      ]),
    };
    const { safeDb, scopedDb } = createScopedDbMock(tx);

    searchGlobalMock.mockResolvedValueOnce(
      Result.ok({
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
        hits: [
          {
            ...entitySearchIdentity("entity_1"),
            entityId: "entity_1",
            headline: null,
            lastEditedByImage: null,
            lastEditedByName: null,
            mimeType: "application/pdf",
            title: "First.pdf",
            type: "document",
            updatedAt: "2026-04-30T08:00:00.000Z",
            workspaceId: firstWorkspaceId,
            workspaceName: "First matter",
          },
          {
            ...entitySearchIdentity("entity_2"),
            entityId: "entity_2",
            headline: null,
            lastEditedByImage: null,
            lastEditedByName: null,
            mimeType: "application/pdf",
            title: "Second.pdf",
            type: "document",
            updatedAt: "2026-04-30T08:00:00.000Z",
            workspaceId: secondWorkspaceId,
            workspaceName: "Second matter",
          },
        ],
        nextCursor: null,
        chatCoverage: "complete",
        totalCount: 2,
      }),
    );

    const result = await createSearchSummaryChatThread({
      runTarget: CHAT_CLOUD_RUN_TARGET,
      accessibleWorkspaceIds: [firstWorkspaceId, secondWorkspaceId],
      grantedScopes: undefined,
      body: {
        ...emptySearchSummaryFilters(),
        citations: [{ number: 1 }],
        limit: 2,
        query: "motion",
        summary: "Relevant documents [1].",
        title: "Search summary",
      },
      organizationId,
      safeDb,
      search: searchGlobalMock,
      flushSearchRepairs: flushSearchRepairsMock,
      scopedDb,
      userId: toSafeId<"user">("user_1"),
      recordAuditEvent: noopAuditRecorder,
    });

    expect(result).toHaveProperty("threadId");
    expect(insertMock).toHaveBeenCalled();
    const inserted = insertedValues.at(0);
    expect(inserted).toMatchObject({ workspaceId: null });
    // Multi-workspace summaries must record EVERY contributing
    // workspace; RLS rejects the read if the user loses access to
    // ANY of them. Order is not guaranteed, so compare as a set.
    expect(new Set(extractDataWorkspaceIds(inserted))).toEqual(
      new Set([firstWorkspaceId, secondWorkspaceId]),
    );
    expect(insertedValues.at(1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "user", workspaceId: null }),
        expect.objectContaining({ role: "assistant", workspaceId: null }),
      ]),
    );
  });

  test("regression: never stores a global summary thread without a data scope", async () => {
    // A summary chat with no workspace data scope would be visible
    // through the global chat list to any user who keeps the same
    // user_id, regardless of their current workspace access. The
    // RLS policy permits empty `data_workspace_ids` only for true
    // global chats — any thread that embeds workspace content must
    // record those workspaces here.
    const organizationId = toSafeId<"organization">("org_1");
    const workspaceId = toSafeId<"workspace">("ws_1");
    const insertedValues: unknown[] = [];
    const tx = {
      query: { workspaces: {} },
      insert: mock((_table: unknown) => ({
        values: mock(async (values: unknown) => {
          insertedValues.push(values);
        }),
      })),
      select: selectSearchDocumentsMock([
        {
          workspaceId,
          entityId: toSafeId<"entity">("entity_1"),
          searchableText: "Document content",
        },
      ]),
    };
    const { safeDb, scopedDb } = createScopedDbMock(tx);

    searchGlobalMock.mockResolvedValueOnce(
      Result.ok({
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
        hits: [
          {
            ...entitySearchIdentity("entity_1"),
            entityId: "entity_1",
            headline: null,
            lastEditedByImage: null,
            lastEditedByName: null,
            mimeType: "application/pdf",
            title: "Motion.pdf",
            type: "document",
            updatedAt: "2026-04-30T08:00:00.000Z",
            workspaceId,
            workspaceName: "Motion matter",
          },
        ],
        nextCursor: null,
        chatCoverage: "complete",
        totalCount: 1,
      }),
    );

    await createSearchSummaryChatThread({
      runTarget: CHAT_CLOUD_RUN_TARGET,
      accessibleWorkspaceIds: [workspaceId],
      grantedScopes: undefined,
      body: {
        ...emptySearchSummaryFilters(),
        citations: [{ number: 1 }],
        limit: 1,
        query: "motion",
        summary: "Relevant document [1].",
        title: "Search summary",
      },
      organizationId,
      safeDb,
      search: searchGlobalMock,
      flushSearchRepairs: flushSearchRepairsMock,
      scopedDb,
      userId: toSafeId<"user">("user_1"),
      recordAuditEvent: noopAuditRecorder,
    });

    const inserted = insertedValues.at(0);
    const dataIds = extractDataWorkspaceIds(inserted);
    expect(dataIds.length).toBeGreaterThan(0);
    expect(dataIds).toContain(workspaceId);
  });
});

const extractDataWorkspaceIds = (
  value: unknown,
): readonly SafeId<"workspace">[] => {
  if (
    typeof value === "object" &&
    value !== null &&
    "dataWorkspaceIds" in value &&
    Array.isArray(value.dataWorkspaceIds)
  ) {
    const ids: SafeId<"workspace">[] = value.dataWorkspaceIds;
    return ids;
  }
  return [];
};

describe("search query validation", () => {
  test.each([
    ["42601", "invalid"],
    ["57P01", "failed"],
  ] as const)("classifies PostgreSQL %s as %s", async (errno, type) => {
    const failure = new DrizzleQueryError(
      "select 1",
      [],
      new SQL.PostgresError("Query validation failed", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno,
        detail: "",
        hint: "",
        severity: "ERROR",
      }),
    );
    const { scopedDb } = createScopedDbMock({
      execute: async () => {
        throw failure;
      },
    });
    const validation = await validateSearchQueryWithPostgres({
      query: "contract",
      scopedDb,
    });
    expect(validation).toMatchObject({ type });
    if (type === "failed") {
      expect(validation).toEqual(expect.objectContaining({ cause: failure }));
    }
  });
});

test("search summary refuses unreadable provenance before writing a chat thread", async () => {
  const organizationId = toSafeId<"organization">("org_1");
  const write = mock();
  const { safeDb, scopedDb } = createScopedDbMock({ insert: write });
  const result = await createSearchSummaryChatThread({
    runTarget: CHAT_CLOUD_RUN_TARGET,
    accessibleWorkspaceIds: [],
    grantedScopes: undefined,
    body: {
      ...emptySearchSummaryFilters(),
      citations: [],
      limit: 1,
      query: "motion",
      summary: "Relevant result.",
      title: "Search summary",
    },
    organizationId,
    safeDb,
    scopedDb,
    search: async () =>
      Result.err(
        new ArtefactProvenanceDecodeError({
          message: "Invalid stored artefact provenance",
        }),
      ),
    flushSearchRepairs: flushSearchRepairsMock,
    userId: toSafeId<"user">("user_1"),
    recordAuditEvent: noopAuditRecorder,
  });
  expect(result).toMatchObject({
    code: 500,
    response: { message: "Search results could not be read" },
  });
  expect(write).not.toHaveBeenCalled();
  expect(flushSearchRepairsMock).not.toHaveBeenCalled();
});

describe("matter search contexts", () => {
  const workspaceId = toSafeId<"workspace">("ws_1");
  const load = async (search: typeof searchGlobalMock) => {
    const { scopedDb } = createScopedDbMock({});
    return await loadMatterSearchContexts({
      accessibleWorkspaceIds: [workspaceId],
      grantedScopes: undefined,
      organizationId: toSafeId<"organization">("org_1"),
      query: "motion",
      scopedDb,
      search,
      userId: toSafeId<"user">("user_1"),
      workspaceId,
    });
  };

  test("searches only the matter's own files", async () => {
    searchGlobalMock.mockResolvedValueOnce(
      Result.ok({
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
        hits: [],
        nextCursor: null,
        chatCoverage: "complete",
        totalCount: 0,
      }),
    );

    const result = await load(searchGlobalMock);

    expect(result.isOk() && result.value).toEqual([]);
    const call = searchGlobalMock.mock.calls.at(0)?.[0];
    expect(call).toMatchObject({
      selectedWorkspaceIds: [workspaceId],
      types: ["document", "folder", "task", "message", "link"],
    });
  });

  test("answers unreadable provenance as a server error", async () => {
    searchGlobalMock.mockResolvedValueOnce(
      Result.err(
        new ArtefactProvenanceDecodeError({
          message: "Invalid stored artefact provenance",
        }),
      ),
    );

    const result = await load(searchGlobalMock);

    expect(result.isErr() && result.error).toMatchObject({
      status: 500,
      message: "Search results could not be read",
    });
  });
});
