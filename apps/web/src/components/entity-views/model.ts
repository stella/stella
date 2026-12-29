import type { EntityViewEntry } from "./types";

export const entryDueDate = (entry: EntityViewEntry) =>
  entry.type === "entity" ? entry.entity.dueDate : entry.projection.dueDate;
