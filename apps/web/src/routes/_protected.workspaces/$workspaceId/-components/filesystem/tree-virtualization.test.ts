import { describe, expect, test } from "bun:test";

import type { TableTreeNode } from "@/components/workspaces/table/types";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceEntity } from "@/lib/types";

import {
  flattenFilesystemRows,
  planFilesystemReveal,
} from "./tree-virtualization";

const safeEntityId = (value: string) => toSafeId<"entity">(value);
const entityIds = (...values: string[]) => values.map(safeEntityId);

const entity = (
  entityId: string,
  kind: WorkspaceEntity["kind"],
  children: TableTreeNode[] = [],
): TableTreeNode => ({
  entityId: toSafeId<"entity">(entityId),
  kind,
  name: entityId,
  parentId: null,
  createdAt: "2025-01-01T00:00:00.000Z",
  createdBy: null,
  createdByUserId: null,
  createdByImage: null,
  createdByDeletedAt: null,
  updatedAt: null,
  version: 1,
  currentVersionReference: null,
  status: null,
  priority: null,
  listItemType: kind === "task" ? "task" : null,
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
  fields: {},
  children,
});

describe("filesystem row virtualization", () => {
  test("puts folders first while keeping the existing order within each sibling group", () => {
    const rows = flattenFilesystemRows(
      [
        entity("document-root-first", "document"),
        entity("folder-root-first", "folder", [
          entity("document-child-first", "document"),
          entity("folder-child-first", "folder"),
          entity("document-child-second", "document"),
          entity("folder-child-second", "folder"),
        ]),
        entity("document-root-second", "document"),
        entity("folder-root-second", "folder"),
      ],
      new Set(["folder-root-first"]),
    );

    expect(rows.map((row) => row.node.entityId)).toEqual(
      entityIds(
        "folder-root-first",
        "folder-child-first",
        "folder-child-second",
        "document-child-first",
        "document-child-second",
        "folder-root-second",
        "document-root-first",
        "document-root-second",
      ),
    );
  });

  test("flattens expanded folders depth-first", () => {
    const rows = flattenFilesystemRows(
      [
        entity("folder-a", "folder", [
          entity("doc-a-1", "document"),
          entity("folder-b", "folder", [entity("doc-b-1", "document")]),
        ]),
        entity("doc-root", "document"),
      ],
      new Set(["folder-a", "folder-b"]),
    );

    expect(rows.map((row) => row.node.entityId)).toEqual(
      entityIds("folder-a", "folder-b", "doc-b-1", "doc-a-1", "doc-root"),
    );
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 2, 1, 0]);
    const nestedDoc = rows.at(2);
    expect(nestedDoc).toBeDefined();
    if (!nestedDoc) {
      throw new Error("Expected nested document row");
    }
    expect([...nestedDoc.ancestorIds]).toEqual(["folder-a", "folder-b"]);
  });

  test("omits collapsed descendants while preserving later roots", () => {
    const rows = flattenFilesystemRows(
      [
        entity("folder-a", "folder", [
          entity("doc-a-1", "document"),
          entity("folder-b", "folder", [entity("doc-b-1", "document")]),
        ]),
        entity("doc-root", "document"),
      ],
      new Set(["folder-a"]),
    );

    expect(rows.map((row) => row.node.entityId)).toEqual(
      entityIds("folder-a", "folder-b", "doc-a-1", "doc-root"),
    );
    const nestedFolder = rows.at(1);
    expect(nestedFolder).toBeDefined();
    if (!nestedFolder) {
      throw new Error("Expected nested folder row");
    }
    expect([...nestedFolder.ancestorIds]).toEqual(["folder-a"]);
  });
});

describe("filesystem reveal", () => {
  const roots = [
    entity("folder-a", "folder", [
      entity("doc-a-1", "document"),
      entity("folder-b", "folder", [entity("doc-b-1", "document")]),
    ]),
    entity("doc-root", "document"),
  ];

  test("expands a collapsed path and lands on the revealed folder's row", () => {
    const reveal = planFilesystemReveal({
      ancestorIds: ["folder-a"],
      entityId: "folder-b",
      expandedIds: new Set(),
      roots,
    });
    if (!reveal) {
      throw new Error("Expected a reveal plan");
    }

    expect(reveal.expandedIds).toEqual(new Set(["folder-a", "folder-b"]));
    const rows = flattenFilesystemRows(roots, reveal.expandedIds);
    expect(rows.at(reveal.rowIndex)?.node.entityId).toBe(
      safeEntityId("folder-b"),
    );
  });

  test("keeps folders the user already expanded", () => {
    const reveal = planFilesystemReveal({
      ancestorIds: [],
      entityId: "doc-root",
      expandedIds: new Set(["folder-a"]),
      roots,
    });

    // Expanded folder-a keeps folder-b ahead of its document sibling.
    expect(reveal?.rowIndex).toBe(3);
    expect(reveal?.expandedIds.has("folder-a")).toBe(true);
  });

  test("returns null for an entity outside the rendered tree", () => {
    expect(
      planFilesystemReveal({
        ancestorIds: [],
        entityId: "filtered-out",
        expandedIds: new Set(),
        roots,
      }),
    ).toBeNull();
  });
});
