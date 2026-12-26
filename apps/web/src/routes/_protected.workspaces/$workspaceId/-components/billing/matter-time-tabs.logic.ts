import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import type { PermissionInput } from "@stll/permissions";

export const MATTER_TIME_TAB_LABELS = {
  personal: "billing.approval.myTime",
  expenses: "common.expenses",
  approvals: "billing.approval.title",
} as const;

export type MatterTimeTab = keyof typeof MATTER_TIME_TAB_LABELS;

/** What a role needs for each; a matter's lead may also approve expenses. */
export const MATTER_TIME_ACCESS = {
  personal: { timeEntry: ["read"] },
  expenses: BILLING_MATTER_READ_PERMISSION,
  approvals: { timeEntry: ["approve"] },
} as const satisfies Record<MatterTimeTab, PermissionInput>;

/** Those the member may open, in the order they stand. */
export const matterTimeTabs = (
  may: Record<MatterTimeTab, boolean>,
): MatterTimeTab[] => {
  const tabs: MatterTimeTab[] = [];
  if (may.personal) {
    tabs.push("personal");
  }
  if (may.expenses) {
    tabs.push("expenses");
  }
  if (may.approvals) {
    tabs.push("approvals");
  }
  return tabs;
};
