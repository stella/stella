import { describe, expect, test } from "bun:test";

import {
  admitsWorkspaceStatus,
  usableWorkspaceIds,
} from "@/api/lib/auth/accessible-workspace";
import { createSafeId } from "@/api/lib/branded-types";

describe("which matters an operation admits", () => {
  test.each([
    { status: "active", write: true, archivedRead: true },
    { status: "archived", write: false, archivedRead: true },
    { status: "deleting", write: false, archivedRead: false },
    { status: null, write: false, archivedRead: false },
    { status: undefined, write: false, archivedRead: false },
  ] as const)(
    "a matter with status $status: writes $write, archived reads $archivedRead",
    ({ status, write, archivedRead }) => {
      expect(admitsWorkspaceStatus(status, "active")).toBe(write);
      expect(admitsWorkspaceStatus(status, "active-or-archived")).toBe(
        archivedRead,
      );
    },
  );

  test("chat reaches active and archived matters, never one being deleted", () => {
    const active = createSafeId<"workspace">();
    const archived = createSafeId<"workspace">();
    const deleting = createSafeId<"workspace">();

    expect(
      usableWorkspaceIds([
        { id: deleting, status: "deleting" },
        { id: active, status: "active" },
        { id: archived, status: "archived" },
      ]),
    ).toEqual([active, archived]);
  });
});
