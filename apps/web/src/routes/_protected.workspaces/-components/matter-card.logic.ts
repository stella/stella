import {
  workspaceAcceptsWrites,
  type WorkspaceStatus,
} from "@stll/api-contract/workspace-status";
import { Temporal } from "@stll/time";

export const matterCardPreviewEnabled = (
  status: WorkspaceStatus,
  previewRequested: boolean,
) => workspaceAcceptsWrites(status) && previewRequested;

export type DeadlineUrgency = "overdue" | "soon" | "thisWeek" | "later";

type DeadlineUrgencyOptions = {
  deadline: Temporal.PlainDate;
  /** The organization's calendar day. */
  today: string;
};

/** How near a deadline is, in whole days of the organization's calendar. */
export const deadlineUrgency = ({
  deadline,
  today,
}: DeadlineUrgencyOptions): DeadlineUrgency => {
  const { days } = Temporal.PlainDate.from(today).until(deadline);
  if (days < 0) {
    return "overdue";
  }
  if (days < 2) {
    return "soon";
  }
  return days < 7 ? "thisWeek" : "later";
};
