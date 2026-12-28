import { BILLING_STATUS } from "@stll/api-contract";

import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { expensesOptions } from "@/lib/workspaces/queries/expenses";
import { timeEntriesOptions } from "@/lib/workspaces/queries/time-entries";

export const submittedMatterTimeOptions = (
  workspaceId: string,
  userId: string,
) =>
  timeEntriesOptions(workspaceId, userId, {
    status: BILLING_STATUS.SUBMITTED,
  });

export const approvedMatterTimeOptions = (
  workspaceId: string,
  userId: string,
) =>
  timeEntriesOptions(workspaceId, userId, {
    status: BILLING_STATUS.APPROVED,
  });

type MatterExpensesOptions = { grant: BillingReadGrant; workspaceId: string };

export const draftMatterExpensesOptions = ({
  grant,
  ...options
}: MatterExpensesOptions) =>
  expensesOptions(grant, {
    ...options,
    filters: { status: BILLING_STATUS.DRAFT },
  });

export const approvedMatterExpensesOptions = ({
  grant,
  ...options
}: MatterExpensesOptions) =>
  expensesOptions(grant, {
    ...options,
    filters: { status: BILLING_STATUS.APPROVED },
  });
