import { expect, test } from "bun:test";

import {
  TASK_CLOSED_STATUSES,
  TASK_STATUS,
  TASK_STATUSES,
} from "@stll/api-contract/entity-options";
import { ENTITY_VIEW_GROUP } from "@stll/api-contract/entity-views";

import { getEntityViewKanbanCreationStatus } from "./kanban.logic";

test("offers task creation only in non-terminal task status columns", () => {
  const availableStatuses = TASK_STATUSES.flatMap(
    (status) =>
      getEntityViewKanbanCreationStatus(ENTITY_VIEW_GROUP.STATUS, status) ?? [],
  );

  expect(availableStatuses).toEqual(
    TASK_STATUSES.filter(
      (status) => !TASK_CLOSED_STATUSES.some((closed) => closed === status),
    ),
  );
  expect(
    getEntityViewKanbanCreationStatus(ENTITY_VIEW_GROUP.MATTER, "open"),
  ).toBeNull();
  expect(
    getEntityViewKanbanCreationStatus(ENTITY_VIEW_GROUP.STATUS, null),
  ).toBeNull();
});

test("starts tasks as open in the task kind column", () => {
  expect(
    getEntityViewKanbanCreationStatus(ENTITY_VIEW_GROUP.KIND, "task"),
  ).toBe(TASK_STATUS.OPEN);
  expect(
    getEntityViewKanbanCreationStatus(ENTITY_VIEW_GROUP.KIND, "document"),
  ).toBeNull();
});
