import { expect, test } from "bun:test";

import {
  currentAccountDeletionReassignments,
  validAccountDeletionReassignments,
} from "./deletion-reassignments.logic";

const tasks = [
  { entityId: "task", workspaceId: "matter" },
  { entityId: "second", workspaceId: "matter" },
];
const members = [
  { workspaceId: "matter", userId: "member" },
  { workspaceId: "other", userId: "outsider" },
];
test("account erasure permits default and partial handoff", () => {
  expect(
    validAccountDeletionReassignments({ tasks, members, reassignments: {} }),
  ).toBe(true);
  expect(
    validAccountDeletionReassignments({
      tasks,
      members,
      reassignments: { task: null },
    }),
  ).toBe(true);
  expect(
    validAccountDeletionReassignments({
      tasks,
      members,
      reassignments: { task: "member" },
    }),
  ).toBe(true);
});
test("a choice stands as long as its task and its member do", () => {
  expect(
    currentAccountDeletionReassignments({
      tasks,
      members,
      reassignments: {
        task: "member",
        second: "outsider",
        finished: "member",
      },
    }),
  ).toEqual({ task: "member" });
});
test("an explicit handoff must name a current member of that matter", () => {
  expect(
    validAccountDeletionReassignments({
      tasks,
      members,
      reassignments: { task: "outsider" },
    }),
  ).toBe(false);
  expect(
    validAccountDeletionReassignments({
      tasks,
      members,
      reassignments: { task: "departed" },
    }),
  ).toBe(false);
});
