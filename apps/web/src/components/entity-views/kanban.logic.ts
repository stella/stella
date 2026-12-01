import {
  isClosedTaskStatus,
  isTaskStatus,
  TASK_STATUS,
} from "@stll/api-contract/entity-options";
import { ENTITY_VIEW_GROUP } from "@stll/api-contract/entity-views";

export const getEntityViewKanbanCreationStatus = (
  groupingPropertyId: string,
  columnValue: string | null,
) => {
  if (
    groupingPropertyId === ENTITY_VIEW_GROUP.STATUS &&
    isTaskStatus(columnValue) &&
    !isClosedTaskStatus(columnValue)
  ) {
    return columnValue;
  }
  if (groupingPropertyId === ENTITY_VIEW_GROUP.KIND && columnValue === "task") {
    return TASK_STATUS.OPEN;
  }
  return null;
};
