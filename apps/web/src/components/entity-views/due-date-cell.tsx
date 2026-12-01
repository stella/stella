import { DueDateDisplay } from "@/components/workspaces/tasks/due-date-display";

import { entryDueDate } from "./model";
import type { EntityViewEntry } from "./types";

export const EntityViewDueDateCell = ({
  entry,
}: {
  entry: EntityViewEntry;
}) => {
  const date = entryDueDate(entry);
  if (!date) {
    return null;
  }

  if (entry.type === "entity" && entry.entity.kind === "task") {
    return <DueDateDisplay date={date} taskStatus={entry.entity.status} />;
  }

  return <DueDateDisplay date={date} />;
};
