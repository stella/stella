import { describe, expect, test } from "bun:test";

import english from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { MatterActivityItem } from "@/lib/workspaces/queries";

import {
  activityDayKey,
  activityPlace,
  CHANGED_FIELD_LABEL_KEYS,
  groupActivityItems,
  resolveVisibleActivityTriggerType,
  ROW_ACTION_LABEL_KEYS,
  TARGET_LABEL_KEYS,
  toMatterActivityDateRange,
} from "./activity-panel.logic";

describe("toMatterActivityDateRange", () => {
  test("uses local calendar boundaries and an exclusive end day", () => {
    const range = toMatterActivityDateRange({
      from: "2026-08-01",
      to: "2026-08-13",
    });
    expect(new Date(range.from ?? "").getDate()).toBe(1);
    expect(new Date(range.toExclusive ?? "").getDate()).toBe(14);
  });

  test("preserves open date bounds", () => {
    expect(toMatterActivityDateRange({ from: null, to: null })).toEqual({
      from: null,
      toExclusive: null,
    });
  });
});

const LOCAL_NOON = new Date(2026, 6, 30, 12).getTime();
const LOCAL_MIDNIGHT = new Date(2026, 6, 31).getTime();

type ItemOptions = {
  action?: MatterActivityItem["action"];
  activityAt?: string;
  changedFields?: MatterActivityItem["changedFields"];
  detail?: MatterActivityItem["detail"];
  performer?: MatterActivityItem["performer"];
  runId: string | null;
  target?: Partial<MatterActivityItem["target"]>;
};

const item = (
  id: string,
  {
    action = "update",
    activityAt = "2026-07-30T12:00:00.000Z",
    changedFields = [],
    detail = { type: "none" },
    performer = { name: "Review agent", type: "agent" },
    runId,
    target,
  }: ItemOptions,
): MatterActivityItem => ({
  action,
  activityAt,
  approval: { status: "not_required", user: null },
  category: "documents",
  changedFields,
  detail,
  id: toSafeId<"auditLog">(id),
  performer,
  runId,
  target: {
    color: null,
    deleted: false,
    encrypted: false,
    entityId: "entity-1",
    fieldId: "field-1",
    hasThumbnail: false,
    id: "entity-1",
    kind: "document",
    mimeType: "application/pdf",
    name: "Agreement.pdf",
    pdfFileId: null,
    placeholder: null,
    propertyId: "property-1",
    ...target,
  },
  trigger: {
    source: "chat",
    type: "user_dispatch",
    user: null,
  },
});

describe("activity provenance", () => {
  test("hides direct activity", () => {
    expect(resolveVisibleActivityTriggerType("direct")).toBeNull();
  });

  test.each([
    "user_dispatch",
    "agent_delegation",
    "schedule",
    "webhook",
    "credential",
    "system",
  ])("retains the %s trigger", (trigger) => {
    expect(resolveVisibleActivityTriggerType(trigger)).toBe(trigger);
  });
});

describe("groupActivityItems", () => {
  test("folds consecutive updates only for the same target and actor", () => {
    const user = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const updates = [
      item("4", {
        activityAt: "2026-07-30T12:00:30.000Z",
        changedFields: ["priority"],
        performer: user,
        runId: null,
      }),
      item("3", {
        activityAt: "2026-07-30T12:00:20.000Z",
        changedFields: ["status"],
        performer: user,
        runId: null,
      }),
      item("2", {
        activityAt: "2026-07-30T12:00:10.000Z",
        changedFields: ["dueDate"],
        performer: user,
        runId: null,
      }),
      item("1", {
        activityAt: "2026-07-30T12:00:00.000Z",
        changedFields: ["name", "status"],
        performer: user,
        runId: null,
      }),
    ];

    const linkRow = item("6", {
      activityAt: "2026-07-30T12:00:40.000Z",
      detail: { change: "added", linkedName: "Lease.pdf", type: "taskLink" },
      performer: user,
      runId: null,
    });
    expect(groupActivityItems([linkRow, ...updates])).toHaveLength(2);

    const folded = groupActivityItems(updates);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.items).toHaveLength(4);
    expect(
      new Set(folded[0]?.items.flatMap(({ changedFields }) => changedFields)),
    ).toEqual(new Set(["name", "status", "dueDate", "priority"]));

    const later = groupActivityItems([
      ...updates,
      item("5", {
        activityAt: "2026-07-30T11:58:00.000Z",
        changedFields: ["status"],
        performer: user,
        runId: null,
      }),
    ]);
    expect(later).toHaveLength(2);

    const otherUser = groupActivityItems([
      item("4", {
        activityAt: "2026-07-30T12:00:30.000Z",
        changedFields: ["priority"],
        performer: user,
        runId: null,
      }),
      item("6", {
        activityAt: "2026-07-30T12:00:25.000Z",
        changedFields: ["status"],
        performer: { ...user, id: "user-2" },
        runId: null,
      }),
    ]);
    expect(otherUser).toHaveLength(2);
  });

  test("groups only consecutive events from the same AI run", () => {
    const groups = groupActivityItems([
      item("1", { runId: "run-a" }),
      item("2", { runId: "run-a" }),
      item("3", { runId: null }),
      item("4", { runId: "run-a" }),
    ]);

    expect(
      groups.map((group) => group.items.map(({ id }) => String(id))),
    ).toEqual([["1", "2"], ["3"], ["4"]]);
    expect(new Set(groups.map(({ id }) => id)).size).toBe(groups.length);
  });

  test("groups fifty document uploads by one person within one minute", () => {
    const anchor = new Date("2026-07-30T12:00:00.000Z").getTime();
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const uploads = Array.from({ length: 50 }, (_, index) =>
      item(String(index), {
        action: "create",
        activityAt: new Date(anchor - index * 1000).toISOString(),
        performer,
        runId: null,
      }),
    );

    const groups = groupActivityItems(uploads);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.type).toBe("document_batch");
    expect(groups[0]?.items).toHaveLength(50);
  });

  test("starts a new document batch outside the first item's minute", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const groups = groupActivityItems([
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_NOON + 60_000).toISOString(),
        performer,
        runId: null,
      }),
      item("2", {
        action: "create",
        activityAt: new Date(LOCAL_NOON + 1000).toISOString(),
        performer,
        runId: null,
      }),
      item("3", {
        action: "create",
        activityAt: new Date(LOCAL_NOON - 1).toISOString(),
        performer,
        runId: null,
      }),
    ]);

    expect(groups.map(({ items }) => items.length)).toEqual([2, 1]);
  });

  test("splits upload batches at local midnight", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const groups = groupActivityItems([
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_MIDNIGHT + 20_000).toISOString(),
        performer,
        runId: null,
      }),
      item("2", {
        action: "create",
        activityAt: new Date(LOCAL_MIDNIGHT - 20_000).toISOString(),
        performer,
        runId: null,
      }),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups.map(({ items }) => items.length)).toEqual([1, 1]);
  });

  test("splits automation runs at local midnight", () => {
    const groups = groupActivityItems([
      item("1", {
        activityAt: new Date(LOCAL_MIDNIGHT + 20_000).toISOString(),
        runId: "run-a",
      }),
      item("2", {
        activityAt: new Date(LOCAL_MIDNIGHT - 20_000).toISOString(),
        runId: "run-a",
      }),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups.map(({ items }) => items.length)).toEqual([1, 1]);
  });

  test("keeps same-named users in separate upload batches", () => {
    const performer = {
      deletedAt: null,
      image: null,
      name: "Matter Administrator",
      type: "user",
    } as const;
    const groups = groupActivityItems([
      item("1", {
        action: "create",
        performer: { ...performer, id: "user-1" },
        runId: null,
      }),
      item("2", {
        action: "create",
        performer: { ...performer, id: "user-2" },
        runId: null,
      }),
    ]);

    expect(groups).toHaveLength(2);
  });

  test("folds a folder's immediate renames into its create entry", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const folder = { id: "folder-1", kind: "folder", mimeType: null } as const;
    // Newest first, as the API returns them.
    const groups = groupActivityItems([
      item("3", {
        activityAt: new Date(LOCAL_NOON + 8000).toISOString(),
        performer,
        changedFields: ["name"],
        runId: null,
        target: folder,
      }),
      item("2", {
        activityAt: new Date(LOCAL_NOON + 5000).toISOString(),
        performer,
        changedFields: ["name"],
        runId: null,
        target: folder,
      }),
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_NOON).toISOString(),
        performer,
        runId: null,
        target: folder,
      }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.items.map(({ action }) => action)).toEqual(["create"]);
  });

  test("keeps a folder move recorded right after the creation", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const folder = { id: "folder-1", kind: "folder", mimeType: null } as const;
    const groups = groupActivityItems([
      // A move is an update whose change set is not just the name.
      item("2", {
        activityAt: new Date(LOCAL_NOON + 5000).toISOString(),
        performer,
        changedFields: ["parentFolder"],
        runId: null,
        target: folder,
      }),
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_NOON).toISOString(),
        performer,
        runId: null,
        target: folder,
      }),
    ]);

    expect(groups).toHaveLength(2);
  });

  test("keeps a move visible when a rename follows it", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const folder = { id: "folder-1", kind: "folder", mimeType: null } as const;
    // Newest first: the rename and the move fold into one update group,
    // which must not then disappear into the creation.
    const groups = groupActivityItems([
      item("3", {
        activityAt: new Date(LOCAL_NOON + 8000).toISOString(),
        performer,
        changedFields: ["name"],
        runId: null,
        target: folder,
      }),
      item("2", {
        activityAt: new Date(LOCAL_NOON + 5000).toISOString(),
        performer,
        changedFields: ["parentFolder"],
        runId: null,
        target: folder,
      }),
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_NOON).toISOString(),
        performer,
        runId: null,
        target: folder,
      }),
    ]);

    expect(groups).toHaveLength(2);
    expect(
      groups.flatMap((group) =>
        group.items.flatMap(({ changedFields }) => changedFields),
      ),
    ).toContain("parentFolder");
  });

  test("keeps folder updates that are not part of the creation", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const folder = { id: "folder-1", kind: "folder", mimeType: null } as const;
    const differentFolder = groupActivityItems([
      item("2", {
        activityAt: new Date(LOCAL_NOON + 2000).toISOString(),
        performer,
        changedFields: ["name"],
        runId: null,
        target: { ...folder, id: "folder-2" },
      }),
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_NOON).toISOString(),
        performer,
        runId: null,
        target: folder,
      }),
    ]);
    expect(differentFolder).toHaveLength(2);

    const differentPerformer = groupActivityItems([
      item("2", {
        activityAt: new Date(LOCAL_NOON + 2000).toISOString(),
        performer: { ...performer, id: "user-2" },
        changedFields: ["name"],
        runId: null,
        target: folder,
      }),
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_NOON).toISOString(),
        performer,
        runId: null,
        target: folder,
      }),
    ]);
    expect(differentPerformer).toHaveLength(2);
  });

  test("keeps a folder rename outside the creation window", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const folder = { id: "folder-1", kind: "folder", mimeType: null } as const;
    const groups = groupActivityItems([
      item("2", {
        activityAt: new Date(LOCAL_NOON + 61_000).toISOString(),
        performer,
        changedFields: ["name"],
        runId: null,
        target: folder,
      }),
      item("1", {
        action: "create",
        activityAt: new Date(LOCAL_NOON).toISOString(),
        performer,
        runId: null,
        target: folder,
      }),
    ]);

    expect(groups).toHaveLength(2);
  });

  test("keeps folder creates out of document upload batches", () => {
    const performer = {
      deletedAt: null,
      id: "user-1",
      image: null,
      name: "Matter Administrator",
      type: "user",
    } satisfies MatterActivityItem["performer"];
    const groups = groupActivityItems([
      item("1", { action: "create", performer, runId: null }),
      item("2", {
        action: "create",
        performer,
        runId: null,
        target: { id: "folder-1", kind: "folder", mimeType: null },
      }),
      item("3", { action: "create", performer, runId: null }),
    ]);

    expect(groups.map(({ type }) => type)).toEqual([
      "document_batch",
      "single",
      "document_batch",
    ]);
  });

  test("uses local calendar days instead of UTC slices", () => {
    expect(activityDayKey("2026-07-30T12:00:00.000Z")).toBe(
      activityDayKey("2026-07-30T18:00:00.000Z"),
    );
  });
});

describe("review decision folding", () => {
  const reviewer = {
    deletedAt: null,
    id: "user-1",
    image: null,
    name: "Reviewer",
    type: "user",
  } satisfies MatterActivityItem["performer"];

  const decision = (
    id: string,
    { activityAt, runId = null }: { activityAt: string; runId?: string | null },
  ) =>
    item(id, {
      action: "review",
      activityAt,
      performer: reviewer,
      runId,
      target: { id: "run-1", kind: "documentReviewRun" },
    });

  test("collapses a sitting of decisions on one review into one row", () => {
    const groups = groupActivityItems([
      decision("1", { activityAt: "2026-07-30T12:00:00.000Z" }),
      decision("2", { activityAt: "2026-07-30T12:10:00.000Z" }),
      decision("3", { activityAt: "2026-07-30T12:35:00.000Z" }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.type).toBe("review_decisions");
    expect(groups[0]?.items).toHaveLength(3);
  });

  test("folds decisions carrying a run id, which belong to their review", () => {
    const groups = groupActivityItems([
      decision("1", { activityAt: "2026-07-30T12:00:00.000Z", runId: "run-a" }),
      decision("2", { activityAt: "2026-07-30T12:01:00.000Z", runId: "run-a" }),
    ]);

    expect(groups.map(({ type }) => type)).toEqual(["review_decisions"]);
  });

  test("starts a new row past the window, on another review, or another actor", () => {
    const later = groupActivityItems([
      decision("1", { activityAt: "2026-07-30T12:00:00.000Z" }),
      decision("2", { activityAt: "2026-07-30T12:31:00.000Z" }),
    ]);
    expect(later).toHaveLength(2);

    const otherRun = groupActivityItems([
      decision("1", { activityAt: "2026-07-30T12:00:00.000Z" }),
      item("2", {
        action: "review",
        activityAt: "2026-07-30T12:01:00.000Z",
        performer: reviewer,
        runId: null,
        target: { id: "run-2", kind: "documentReviewRun" },
      }),
    ]);
    expect(otherRun).toHaveLength(2);

    const otherActor = groupActivityItems([
      decision("1", { activityAt: "2026-07-30T12:00:00.000Z" }),
      item("2", {
        action: "review",
        activityAt: "2026-07-30T12:01:00.000Z",
        performer: { ...reviewer, id: "user-2", name: "Second reviewer" },
        runId: null,
        target: { id: "run-1", kind: "documentReviewRun" },
      }),
    ]);
    expect(otherActor).toHaveLength(2);
  });

  test("leaves the run's own start as its own row", () => {
    const groups = groupActivityItems([
      item("1", {
        action: "execute",
        activityAt: "2026-07-30T12:00:00.000Z",
        performer: reviewer,
        runId: null,
        target: { id: "run-1", kind: "documentReviewRun" },
      }),
      decision("2", { activityAt: "2026-07-30T12:01:00.000Z" }),
    ]);

    expect(groups.map(({ type }) => type)).toEqual([
      "single",
      "review_decisions",
    ]);
  });
});

describe("feed labels", () => {
  // The maps are typed `Record<Kind, TranslationKey>`, so a missing key or a
  // kind without a label fails the build. What is left to check is that no two
  // kinds share a label and that "automation" labels only automation.
  test("every target kind and action carries a label of its own", () => {
    const targetLabels = Object.values(TARGET_LABEL_KEYS);
    expect(new Set(targetLabels).size).toBe(targetLabels.length);
    expect(Object.keys(TARGET_LABEL_KEYS)).toContain("documentReviewRun");
    for (const [kind, key] of Object.entries(TARGET_LABEL_KEYS)) {
      expect(key.startsWith("workspaces.overview.activity.targets.")).toBe(
        true,
      );
      expect(key === "workspaces.overview.activity.targets.automation").toBe(
        kind === "automation",
      );
    }

    for (const key of Object.values(CHANGED_FIELD_LABEL_KEYS)) {
      expect(key.startsWith("workspaces.overview.activity.fields.")).toBe(true);
    }
    for (const label of Object.values(
      english.workspaces.overview.activity.fields,
    )) {
      expect(label).toBe(label.toLowerCase());
    }

    const actionLabels = Object.values(ROW_ACTION_LABEL_KEYS);
    expect(new Set(actionLabels).size).toBe(actionLabels.length);
    for (const key of actionLabels) {
      expect(key.startsWith("workspaces.overview.activity.actorActions.")).toBe(
        true,
      );
    }
  });
});

const PLACE_OF_KIND = {
  automation: { kind: "automation", place: null },
  correspondence: {
    kind: "correspondence",
    place: { type: "correspondence", correspondenceId: "target-1" },
  },
  court: { kind: "court", place: null },
  document: {
    kind: "document",
    place: { type: "files", entityId: "entity-1" },
  },
  documentReviewRun: {
    kind: "documentReviewRun",
    place: { type: "files", entityId: "entity-1" },
  },
  folder: { kind: "folder", place: { type: "files", entityId: "entity-1" } },
  link: { kind: "link", place: { type: "files", entityId: "entity-1" } },
  matter: { kind: "matter", place: null },
  message: { kind: "message", place: { type: "files", entityId: "entity-1" } },
  playbook: { kind: "playbook", place: null },
  task: { kind: "task", place: { type: "task", taskId: "entity-1" } },
  team: { kind: "team", place: null },
  translationRun: {
    kind: "translationRun",
    place: { type: "files", entityId: "entity-1" },
  },
} as const satisfies {
  [TKind in MatterActivityItem["target"]["kind"]]: {
    kind: TKind;
    place: ReturnType<typeof activityPlace>;
  };
};

describe("activityPlace", () => {
  test.each(Object.values(PLACE_OF_KIND))(
    "a $kind is shown where it lives, and nowhere once deleted",
    ({ kind, place }) => {
      // A run carries its own id; the row to show is its document's.
      const target = { entityId: "entity-1", id: "target-1", kind };
      expect(activityPlace(item("1", { runId: null, target }))).toEqual(place);
      expect(
        activityPlace(
          item("1", { runId: null, target: { ...target, deleted: true } }),
        ),
      ).toBeNull();
    },
  );
});
