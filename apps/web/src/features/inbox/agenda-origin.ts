import { INBOX_LISTS } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";

/**
 * Whose tab an Agenda item stands in. The Agenda reuses `reused` for the next
 * item and closes it once the item is answered. A `kept` tab was opened, or
 * opened again, somewhere else: it stays until the reader closes it.
 */
export const AGENDA_TAB = { REUSED: "reused", KEPT: "kept" } as const;

/** The Agenda list a tab was opened from, which decides its actions. */
export type AgendaOrigin = {
  list: InboxList;
  tab: (typeof AGENDA_TAB)[keyof typeof AGENDA_TAB];
};

export const isAgendaOrigin = (value: unknown): value is AgendaOrigin =>
  typeof value === "object" &&
  value !== null &&
  "list" in value &&
  INBOX_LISTS.some((list) => list === value.list) &&
  "tab" in value &&
  (value.tab === AGENDA_TAB.REUSED || value.tab === AGENDA_TAB.KEPT);
