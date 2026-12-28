import { BILLING_STATUS } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { hasMemberPermission } from "@/api/lib/permission-authorization";

export const canApproveExpenses = (memberRole: AuthorizedMemberRole): boolean =>
  hasMemberPermission(memberRole, { expense: ["approve"] });

/**
 * The matter lead approves the matter's time without the approve grant (they
 * are the approver its time entries are assigned), so they review its
 * expenses on the same terms.
 */
const canReviewMatterExpense = ({
  memberRole,
  currentUserId,
  matterLeadUserId,
}: {
  memberRole: AuthorizedMemberRole;
  currentUserId: SafeId<"user">;
  matterLeadUserId: string | null;
}): boolean =>
  canApproveExpenses(memberRole) ||
  (matterLeadUserId === currentUserId &&
    hasMemberPermission(memberRole, { expense: ["update"] }));

/** Deleting a draft follows time entries: its creator or an approver. */
export const canManageExpense = ({
  memberRole,
  currentUserId,
  expenseUserId,
}: {
  memberRole: AuthorizedMemberRole;
  currentUserId: SafeId<"user">;
  expenseUserId: string | null;
}): boolean =>
  expenseUserId === currentUserId || canApproveExpenses(memberRole);

export const expenseApprovalRequired = () =>
  new HandlerError({
    status: 403,
    code: "permission_denied",
    message:
      "This change needs approval rights. Ask someone who can approve time and expenses.",
    hint: "Ask someone who can approve time and expenses to make this change.",
  });

type ExpenseUpdateRefusalOptions = {
  memberRole: AuthorizedMemberRole;
  currentUserId: SafeId<"user">;
  from: string;
  to: string;
  editsFields: boolean;
  matterLeadUserId: string | null;
};

/**
 * Why the actor cannot make this update, if they cannot. Anyone who edits
 * expenses edits a draft that stays a draft. Approving and returning to draft
 * are review decisions; changing the fields of an approved expense takes the
 * approve grant itself, as it does for time entries, even in the request that
 * returns it to draft.
 */
export const expenseUpdateRefusal = ({
  memberRole,
  currentUserId,
  from,
  to,
  editsFields,
  matterLeadUserId,
}: ExpenseUpdateRefusalOptions): HandlerError | null => {
  const staysDraft = from === BILLING_STATUS.DRAFT && to === from;
  if (staysDraft || canApproveExpenses(memberRole)) {
    return null;
  }
  if (editsFields && from !== BILLING_STATUS.DRAFT) {
    return expenseApprovalRequired();
  }
  return canReviewMatterExpense({
    memberRole,
    currentUserId,
    matterLeadUserId,
  })
    ? null
    : expenseApprovalRequired();
};
