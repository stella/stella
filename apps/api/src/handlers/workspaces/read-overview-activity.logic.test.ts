import { describe, expect, test } from "bun:test";

import type { MatterActivityFilters } from "@stll/api-contract/matter-activity";
import { sha256Base64Url as legacyBase64Url } from "@stll/sha256/node";

import { auditLogs } from "@/api/db/schema";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditAction,
} from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { decodePaginationCursor } from "@/api/lib/pagination";
import { brandPersistedAuditLogId } from "@/api/lib/safe-id-boundaries";
import { TASK_LINK_AUDIT_CHANGE } from "@/api/lib/tasks/entity-link-audit";
import {
  TASK_ASSIGNEE_AUDIT_CHANGE,
  TASK_COMMENT_AUDIT_CHANGE,
} from "@/api/lib/tasks/task-change-audit";

import {
  ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE,
  activityAssigneeUserId,
  activityDetailText,
  activityLinkedEntityId,
  activityTargetSource,
  bindActivityCursorToFilters,
  FEED_ACTIVITY_RESOURCE_TYPES,
  legacyActivityCategory,
  parseFieldAuditResourceId,
  resolveActivityAction,
  resolveActivityCategory,
  resolveActivityDetail,
  resolveActivityRunId,
  timestampMicroseconds,
  VISIBLE_ACTIVITY_ACTION_BY_ACTION,
  VISIBLE_ACTIVITY_ACTIONS,
} from "./read-overview-activity.logic";

const fieldId = toSafeId<"field">("00000000-0000-0000-0000-000000000001");
const entityVersionId = toSafeId<"entityVersion">(
  "00000000-0000-0000-0000-000000000002",
);
const propertyId = "00000000-0000-0000-0000-000000000003";
const MCP_WEB_HANDOFF_AUDIT_ACTION_PREFIX = "mcp_web_handoff.";

const isMcpWebHandoffAuditAction = (
  action: AuditAction,
): action is Extract<
  AuditAction,
  `${typeof MCP_WEB_HANDOFF_AUDIT_ACTION_PREFIX}${string}`
> => action.startsWith(MCP_WEB_HANDOFF_AUDIT_ACTION_PREFIX);

describe("parseFieldAuditResourceId", () => {
  test("keeps persisted field ids on the field lookup path", () => {
    expect(parseFieldAuditResourceId(fieldId)).toEqual({
      fieldId,
      type: "field",
    });
  });

  test("extracts the entity version from composite cell audit ids", () => {
    expect(
      parseFieldAuditResourceId(`${entityVersionId}:${propertyId}`),
    ).toEqual({
      entityVersionId,
      type: "cell",
    });
  });

  test("rejects malformed persisted values before UUID queries", () => {
    expect(
      parseFieldAuditResourceId(`${entityVersionId}:not-a-uuid`),
    ).toBeNull();
    expect(parseFieldAuditResourceId("not-a-field-id")).toBeNull();
  });
});

describe("legacyActivityCategory", () => {
  test("keeps task deletions and member additions in their original categories", () => {
    expect(
      legacyActivityCategory(AUDIT_RESOURCE_TYPE.ENTITY, "task", false),
    ).toBe("tasks");
    expect(
      legacyActivityCategory(AUDIT_RESOURCE_TYPE.WORKSPACE, null, true),
    ).toBe("team");
    expect(
      legacyActivityCategory(AUDIT_RESOURCE_TYPE.WORKSPACE, null, false),
    ).toBe("matter");
    expect(
      legacyActivityCategory(AUDIT_RESOURCE_TYPE.CORRESPONDENCE, null, false),
    ).toBe("correspondence");
  });

  test("keeps legacy task version and field events in Tasks", () => {
    expect(
      legacyActivityCategory(AUDIT_RESOURCE_TYPE.ENTITY_VERSION, "task", false),
    ).toBe("tasks");
    expect(
      legacyActivityCategory(AUDIT_RESOURCE_TYPE.FIELD, "task", false),
    ).toBe("tasks");
  });

  test("overrides stale document categories for task resources", () => {
    expect(
      resolveActivityCategory({
        kind: "task",
        persistedCategory: "documents",
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
        workspaceTeamEvent: false,
      }),
    ).toBe("tasks");
  });

  test("derives automation for legacy playbook activity", () => {
    expect(
      resolveActivityCategory({
        kind: null,
        persistedCategory: "other",
        resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
        workspaceTeamEvent: false,
      }),
    ).toBe("automation");
  });
});

describe("resolveActivityRunId", () => {
  test("recovers legacy flow run ids from the resource", () => {
    expect(
      resolveActivityRunId({
        resourceId: "flow-run-1",
        resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
        runId: null,
      }),
    ).toBe("flow-run-1");
  });

  test("preserves explicit run ids and ignores unrelated resources", () => {
    expect(
      resolveActivityRunId({
        resourceId: "flow-run-1",
        resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
        runId: "dispatch-run-1",
      }),
    ).toBe("dispatch-run-1");
    expect(
      resolveActivityRunId({
        resourceId: "entity-1",
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        runId: null,
      }),
    ).toBeNull();
  });
});

describe("resolveActivityAction", () => {
  test("uses relationship semantics without rewriting entity mutations", () => {
    expect(
      resolveActivityAction({ action: "update", relationshipChange: "add" }),
    ).toBe("add");
    expect(
      resolveActivityAction({
        action: "delete",
        relationshipChange: "remove",
      }),
    ).toBe("remove");
    expect(
      resolveActivityAction({ action: "delete", relationshipChange: null }),
    ).toBe("delete");
  });
});

const defaultFilters = {
  action: "all",
  actorId: null,
  category: "all",
  from: null,
  toExclusive: null,
} as const satisfies MatterActivityFilters;

describe("activity filter cursors", () => {
  const codec = createTimestampIdCursorCodec({
    column: auditLogs.createdAt,
    brandId: brandPersistedAuditLogId,
  });
  const auditLogId = "00000000-0000-0000-0000-000000000004";
  const timestamp = "2026-08-13T09:10:11.123456Z";

  test("round-trips only under the exact filter identity", () => {
    const cursor = bindActivityCursorToFilters({
      codec,
      filters: defaultFilters,
    }).encode(timestamp, auditLogId);
    expect(
      bindActivityCursorToFilters({
        codec,
        filters: defaultFilters,
      }).decode(cursor),
    ).not.toBeNull();

    const changedFilters: MatterActivityFilters[] = [
      { ...defaultFilters, action: "update" },
      { ...defaultFilters, actorId: "user-1" },
      { ...defaultFilters, category: "documents" },
      { ...defaultFilters, from: "2026-08-01T00:00:00.000Z" },
      { ...defaultFilters, toExclusive: "2026-09-01T00:00:00.000Z" },
    ];
    for (const filters of changedFilters) {
      expect(
        bindActivityCursorToFilters({ codec, filters }).decode(cursor),
      ).toBeNull();
    }
  });

  test("keeps the emitted cursor within the accepted bound at maximum filter sizes", () => {
    const cursor = bindActivityCursorToFilters({
      codec,
      filters: {
        action: "execute",
        actorId: "actor".repeat(25).concat("abc"),
        category: "automation",
        from: "2026-08-13T09:10:11.123456+14:00",
        toExclusive: "2026-08-14T09:10:11.123456-14:00",
      },
    }).encode(timestamp, auditLogId);

    expect(cursor.length).toBeLessThanOrEqual(512);
  });
});

describe("activity target sources", () => {
  test("personal search history stays outside matter activity", () => {
    expect(FEED_ACTIVITY_RESOURCE_TYPES).not.toContain(
      AUDIT_RESOURCE_TYPE.SEARCH_HISTORY,
    );
    expect(ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE.search_history).toBeNull();
  });
  test("names or excludes every audited resource type, for every action", () => {
    const resourceTypes = Object.values(AUDIT_RESOURCE_TYPE);
    const actions = Object.values(AUDIT_ACTION);
    expect(resourceTypes.length).toBeGreaterThan(0);

    for (const resourceType of resourceTypes) {
      const source = ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE[resourceType];
      const feeds = FEED_ACTIVITY_RESOURCE_TYPES.includes(resourceType);
      expect(feeds).toBe(source !== null);
      for (const action of actions) {
        const visible = VISIBLE_ACTIVITY_ACTION_BY_ACTION[action];
        if (source === null || visible === null) {
          continue;
        }
        // Whatever the pair, the row resolves to a target the feed can name
        // rather than falling through to an unnamed automation label.
        expect(activityTargetSource(resourceType)).toBe(source);
      }
    }
  });

  test("keeps the automation target for automation runs only", () => {
    const automationTargets = FEED_ACTIVITY_RESOURCE_TYPES.filter(
      (resourceType) =>
        ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE[resourceType] === "automation",
    );

    expect(automationTargets).toEqual([AUDIT_RESOURCE_TYPE.FLOW_RUN]);
    expect(
      ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE[
        AUDIT_RESOURCE_TYPE.CORRESPONDENCE
      ],
    ).toBe("correspondence");
    expect(
      ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE[
        AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN
      ],
    ).toBe("documentReviewRun");
    // Obligations are audited against the task entity they govern, so they
    // read as that task rather than as an unnamed record.
    expect(
      ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE[
        AUDIT_RESOURCE_TYPE.WORK_OBLIGATION
      ],
    ).toBe("entity");
  });

  test("panics on a resource type the allow-list should have filtered", () => {
    expect(() =>
      activityTargetSource(AUDIT_RESOURCE_TYPE.CHAT_MESSAGE),
    ).toThrow("Activity row has no target source: chat_message");
    expect(() => activityTargetSource("not_a_resource_type")).toThrow(
      "Activity row has no target source: not_a_resource_type",
    );
  });

  test("narrates state changes and never access records", () => {
    expect(VISIBLE_ACTIVITY_ACTIONS).not.toContain(AUDIT_ACTION.ACCESS);
    expect(VISIBLE_ACTIVITY_ACTIONS).not.toContain(AUDIT_ACTION.DOWNLOAD);
    expect(VISIBLE_ACTIVITY_ACTIONS).toContain(AUDIT_ACTION.REVIEW);
    expect(VISIBLE_ACTIVITY_ACTIONS).toContain(AUDIT_ACTION.EXECUTE);
  });
});

describe("visible activity actions", () => {
  test("excludes every handoff audit action from the activity feed", () => {
    const handoffActions = Object.values(AUDIT_ACTION).filter(
      isMcpWebHandoffAuditAction,
    );
    expect(handoffActions.length).toBeGreaterThan(0);
    for (const action of handoffActions) {
      expect(VISIBLE_ACTIVITY_ACTION_BY_ACTION[action]).toBeNull();
    }
  });
});

describe("activity date bounds", () => {
  test("retains fractional precision with lowercase RFC 3339 timezone markers", () => {
    const lower = timestampMicroseconds("2026-08-13T09:10:11.800000z");
    const upper = timestampMicroseconds("2026-08-13T09:10:11.900000z");

    expect(lower).not.toBeNull();
    expect(upper).not.toBeNull();
    expect((upper ?? 0n) - (lower ?? 0n)).toBe(100_000n);
  });
});

for (const actorId of [null, "", "Žluťoučký kůň 📄", "e\u0301"]) {
  test(`matter cursor scopes preserve the legacy filter tuple: ${JSON.stringify(actorId)}`, () => {
    const filters = { ...defaultFilters, actorId };
    const codec = createTimestampIdCursorCodec({
      column: auditLogs.createdAt,
      brandId: brandPersistedAuditLogId,
    });
    const timestamp = "2026-08-13T09:10:11.123456Z";
    const id = "00000000-0000-0000-0000-000000000004";
    const cursor = bindActivityCursorToFilters({ codec, filters }).encode(
      timestamp,
      id,
    );
    expect(decodePaginationCursor(cursor)).toEqual([
      codec.encode(timestamp, id),
      legacyBase64Url(
        JSON.stringify([
          filters.category,
          filters.action,
          actorId,
          filters.from,
          filters.toExclusive,
        ]),
      ),
    ]);
  });
}

describe("activity detail", () => {
  const noLink = { metadataChange: null, linkedName: null, personName: null };

  test("names the version a version row is about", () => {
    const deleted = resolveActivityDetail({
      ...noLink,
      changes: {
        deleted: { new: null, old: { entityId: "e", versionNumber: 3 } },
      },
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
    });
    const added = resolveActivityDetail({
      ...noLink,
      changes: { created: { new: { versionNumber: 4 }, old: null } },
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
    });

    expect(deleted).toEqual({
      change: "deleted",
      type: "version",
      versionNumber: 3,
    });
    expect(added).toEqual({
      change: "added",
      type: "version",
      versionNumber: 4,
    });
    expect([added, deleted].map(activityDetailText)).toEqual([
      "added version 4",
      "deleted version 3",
    ]);
  });

  test("leaves a version row without a number to the plain verb", () => {
    expect(
      resolveActivityDetail({
        ...noLink,
        changes: null,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
      }),
    ).toEqual({ type: "none" });
  });

  test("narrates both task link changes", () => {
    const linked = resolveActivityDetail({
      changes: null,
      metadataChange: TASK_LINK_AUDIT_CHANGE.ADDED,
      linkedName: "Lease.pdf",
      personName: null,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    });
    const unlinked = resolveActivityDetail({
      changes: null,
      metadataChange: TASK_LINK_AUDIT_CHANGE.REMOVED,
      linkedName: null,
      personName: null,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    });

    expect(linked).toEqual({
      change: "added",
      linkedName: "Lease.pdf",
      type: "taskLink",
    });
    expect(unlinked).toEqual({
      change: "removed",
      linkedName: null,
      type: "taskLink",
    });
    expect([linked, unlinked].map(activityDetailText)).toEqual([
      "linked Lease.pdf",
      "unlinked",
    ]);
  });

  test("reads a link change only on an entity row", () => {
    expect(
      resolveActivityDetail({
        changes: null,
        metadataChange: TASK_LINK_AUDIT_CHANGE.ADDED,
        linkedName: null,
        personName: null,
        resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
      }),
    ).toEqual({ type: "none" });
  });

  test("tells assignments and comments apart from field updates", () => {
    const change = (metadataChange: string) =>
      resolveActivityDetail({
        changes: null,
        metadataChange,
        linkedName: null,
        personName: "Marta Veselá",
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      });

    expect(
      [
        ...Object.values(TASK_ASSIGNEE_AUDIT_CHANGE),
        ...Object.values(TASK_COMMENT_AUDIT_CHANGE),
        "assignee-reassigned",
      ]
        .map(change)
        .map(activityDetailText),
    ).toEqual([
      "assigned Marta Veselá",
      "unassigned Marta Veselá",
      "added comment",
      "edited comment",
      "deleted comment",
      "",
    ]);
  });

  test("finds the person of an assignment ended with a membership", () => {
    const changes = { assigneeUserId: { old: "user-1", new: null } };
    expect(activityAssigneeUserId({ assigneeUserId: null, changes })).toBe(
      "user-1",
    );
    expect(activityAssigneeUserId({ assigneeUserId: "user-2", changes })).toBe(
      "user-2",
    );
    expect(
      activityAssigneeUserId({ assigneeUserId: null, changes: null }),
    ).toBeNull();
  });

  test("finds the far end of a link from either side", () => {
    const task = "00000000-0000-0000-0000-000000000005";
    const document = "00000000-0000-0000-0000-000000000006";

    expect(
      activityLinkedEntityId({
        linkSourceId: task,
        linkTargetId: document,
        resourceId: task,
      }),
    ).toBe(document);
    expect(
      activityLinkedEntityId({
        linkSourceId: document,
        linkTargetId: task,
        resourceId: task,
      }),
    ).toBe(document);
    expect(
      activityLinkedEntityId({
        linkSourceId: "not-a-uuid",
        linkTargetId: null,
        resourceId: task,
      }),
    ).toBeNull();
  });
});
