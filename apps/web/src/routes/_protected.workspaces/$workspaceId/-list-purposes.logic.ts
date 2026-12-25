import type { ListPurpose } from "@stll/api-contract/list-purposes";
import {
  CalendarClockIcon,
  CircleHelpIcon,
  ClipboardCheckIcon,
  ListIcon,
  QuoteIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";

import { isListItemType } from "@/components/workspaces/tasks/task-detail-constants";
import type { ListItemType } from "@/components/workspaces/tasks/task-detail-constants";

/** The kind of entry a list of each purpose starts with. */
export const PURPOSE_ITEM_TYPE = {
  timeline: "event",
  facts: "fact",
  questions: "issue",
  requirements: "requirement",
  open: "task",
} as const satisfies Record<ListPurpose, ListItemType>;

export const PURPOSE_ICON = {
  timeline: CalendarClockIcon,
  facts: QuoteIcon,
  questions: CircleHelpIcon,
  requirements: ClipboardCheckIcon,
  open: ListIcon,
} as const satisfies Record<ListPurpose, LucideIcon>;

const ITEM_TYPE_PURPOSE = {
  event: "timeline",
  fact: "facts",
  issue: "questions",
  requirement: "requirements",
  task: "open",
} as const satisfies Record<ListItemType, ListPurpose>;

/** The icon of one entry in a list that mixes kinds. */
export const ITEM_TYPE_ICON = {
  event: PURPOSE_ICON.timeline,
  fact: PURPOSE_ICON.facts,
  issue: PURPOSE_ICON.questions,
  requirement: PURPOSE_ICON.requirements,
  task: ClipboardCheckIcon,
} as const satisfies Record<ListItemType, LucideIcon>;

/**
 * What a list made before purposes were recorded is for: one purpose while
 * all its entries are of one kind, else none in particular.
 */
export const purposeOfEntries = (
  entries: readonly { itemType: string | null }[],
): ListPurpose => {
  const kind = entries.at(0)?.itemType ?? null;
  return isListItemType(kind) &&
    entries.every(({ itemType }) => itemType === kind)
    ? ITEM_TYPE_PURPOSE[kind]
    : "open";
};

/** Whether an entry of this kind has a day it happened, as opposed to a day
 *  it is due. */
export const listItemHappens = (type: string | null) =>
  type === "event" || type === "fact";
