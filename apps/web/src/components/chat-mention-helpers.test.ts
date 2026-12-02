import { describe, expect, test } from "bun:test";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import {
  buildEntityMentionOption,
  buildWorkspaceMentionOptions,
  claimPendingMentionSearch,
  getMentionViewScope,
  settleLatestMentionSearch,
} from "@/components/chat-mention-helpers";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceEntity } from "@/lib/types";

describe("buildWorkspaceMentionOptions", () => {
  test("returns workspaces while first view ids are still loading", () => {
    expect(
      buildWorkspaceMentionOptions({
        firstViewIdsByWorkspaceId: undefined,
        workspaces: [
          { id: "ws_alpha", name: "Alpha Matter", color: "--option-amber" },
          { id: "ws_beta", name: "Beta Matter", color: null },
        ],
      }),
    ).toEqual([
      {
        resource: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("ws_alpha"),
        }),
        label: "Alpha Matter",
        color: "--option-amber",
        category: "workspace",
        kind: "workspace",
        mimeType: null,
      },
      {
        resource: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("ws_beta"),
        }),
        label: "Beta Matter",
        color: null,
        category: "workspace",
        kind: "workspace",
        mimeType: null,
      },
    ]);
  });

  test("includes only workspaces that have an openable view and preserves workspace ids", () => {
    expect(
      buildWorkspaceMentionOptions({
        firstViewIdsByWorkspaceId: {
          ws_alpha: "view_alpha",
          ws_beta: null,
        },
        workspaces: [
          { id: "ws_alpha", name: "Alpha Matter", color: "--option-amber" },
          { id: "ws_beta", name: "Beta Matter", color: null },
        ],
      }),
    ).toEqual([
      {
        resource: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("ws_alpha"),
        }),
        label: "Alpha Matter",
        color: "--option-amber",
        category: "workspace",
        kind: "workspace",
        mimeType: null,
        sourceViewId: "view_alpha",
      },
    ]);
  });
});

describe("buildEntityMentionOption", () => {
  test("preserves source workspace context for cross-matter entity mentions", () => {
    const entity: WorkspaceEntity = {
      entityId: toSafeId<"entity">("ent_1"),
      kind: "document",
      name: "Closing Binder",
      parentId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      createdBy: null,
      createdByUserId: null,
      createdByImage: null,
      createdByDeletedAt: null,
      updatedAt: null,
      version: 1,
      currentVersionReference: null,
      status: null,
      priority: null,
      listItemType: "task",
      dueDate: null,
      agendaKind: "task",
      startAt: null,
      endAt: null,
      occurredAt: null,
      remindAt: null,
      allDay: false,
      timeZone: null,
      location: null,
      onlineMeetingUrl: null,
      availability: null,
      sensitivity: null,
      organizer: null,
      attendees: null,
      recurrence: null,
      agendaSource: "manual",
      externalSource: null,
      externalId: null,
      externalChangeKey: null,
      externalICalUid: null,
      readOnly: false,
      sortOrder: null,
      activeEditBy: null,
      cellMetadata: {},
      assignees: [],
      fields: {
        [toSafeId<"property">("file")]: {
          id: toSafeId<"field">("field_1"),
          entityId: toSafeId<"entity">("ent_1"),
          propertyId: toSafeId<"property">("file"),
          content: {
            version: 1,
            type: "file",
            id: "file_1",
            fileName: "closing-binder.pdf",
            mimeType: "application/pdf",
            sizeBytes: 42,
            encrypted: false,
            sha256Hex:
              "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            pdfFileId: null,
          },
        },
      },
    };

    expect(
      buildEntityMentionOption({
        entity,
        matterId: "ws_other",
        sourceWorkspaceId: "ws_other",
      }),
    ).toEqual({
      resource: resourceRef({
        type: RESOURCE_TYPE.ENTITY,
        id: toSafeId<"entity">("ent_1"),
      }),
      label: "Closing Binder",
      category: "entity",
      kind: "document",
      mimeType: "application/pdf",
      matterId: "ws_other",
      sourceWorkspaceId: "ws_other",
    });
  });
});

describe("getMentionViewScope", () => {
  test("returns the selected view filters and sorts for mention queries", () => {
    expect(
      getMentionViewScope({
        filters: [
          {
            type: "predicate",
            operand: { type: "property", propertyId: "name" },
            op: "contains",
            value: "nda",
          },
        ],
        sorts: [{ propertyId: "updatedAt", desc: true }],
      }),
    ).toEqual({
      filters: [
        {
          type: "predicate",
          operand: { type: "property", propertyId: "name" },
          op: "contains",
          value: "nda",
        },
      ],
      sorts: [{ propertyId: "updatedAt", desc: true }],
    });
  });

  test("falls back to an empty scope when no view is available", () => {
    expect(getMentionViewScope(null)).toEqual({
      filters: [],
      sorts: [],
    });
  });
});

describe("settleLatestMentionSearch", () => {
  const recordSettlement = () => {
    const settled: { resolved: string[][]; rejected: unknown[] } = {
      resolved: [],
      rejected: [],
    };
    return {
      settled,
      resolve: (items: string[]) => {
        settled.resolved.push(items);
      },
      reject: (error: unknown) => {
        settled.rejected.push(error);
      },
    };
  };

  test("resolves the items of the current search", async () => {
    const { settled, resolve, reject } = recordSettlement();

    await settleLatestMentionSearch({
      search: async () => ["Alpha"],
      claim: () => true,
      resolve,
      reject,
    });

    expect(settled).toEqual({ resolved: [["Alpha"]], rejected: [] });
  });

  test("rejects a current search that fails", async () => {
    const { settled, resolve, reject } = recordSettlement();
    const failure = new TypeError("Failed to fetch");

    await settleLatestMentionSearch({
      search: async () => {
        throw failure;
      },
      claim: () => true,
      resolve,
      reject,
    });

    expect(settled).toEqual({ resolved: [], rejected: [failure] });
  });

  test("leaves a search replaced by a newer one unsettled", async () => {
    const { settled, resolve, reject } = recordSettlement();

    await settleLatestMentionSearch({
      search: async () => {
        throw new TypeError("Failed to fetch");
      },
      claim: () => false,
      resolve,
      reject,
    });

    expect(settled).toEqual({ resolved: [], rejected: [] });
  });

  test("rejects the pending search held in a ref and frees its slot", async () => {
    const { settled, resolve, reject } = recordSettlement();
    const failure = new TypeError("Failed to fetch");
    const slot: { current: { resolve: typeof resolve } | null } = {
      current: { resolve },
    };

    await settleLatestMentionSearch({
      search: async () => {
        throw failure;
      },
      claim: () => claimPendingMentionSearch(slot, resolve),
      resolve,
      reject,
    });

    expect(settled).toEqual({ resolved: [], rejected: [failure] });
    expect(slot.current).toBeNull();
  });

  test("keeps the slot of a newer search held in a ref", async () => {
    const { settled, resolve, reject } = recordSettlement();
    const newer = { resolve: (_items: string[]) => {} };
    const slot: { current: { resolve: typeof resolve } | null } = {
      current: newer,
    };

    await settleLatestMentionSearch({
      search: async () => {
        throw new TypeError("Failed to fetch");
      },
      claim: () => claimPendingMentionSearch(slot, resolve),
      resolve,
      reject,
    });

    expect(settled).toEqual({ resolved: [], rejected: [] });
    expect(slot.current).toBe(newer);
  });
});
