import { abortTransaction } from "@/api/db/safe-db";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  memberCleanupBusy,
  tryLockAccountMemberCleanup,
} from "@/api/lib/member-assignment-offboarding";
import { lockAccountHoldFences } from "@/api/lib/workspaces/legal-holds/holds";

type OpenAccountDeletionOptions = {
  tx: Transaction;
  organizationIds: readonly SafeId<"organization">[];
  userId: SafeId<"user">;
};

/** Takes the locks an account deletion holds before its first step. */
export const openAccountDeletion = async ({
  tx,
  organizationIds,
  userId,
}: OpenAccountDeletionOptions): Promise<void> => {
  if (
    (await lockAccountHoldFences({ tx, organizationIds, userId })) === "busy"
  ) {
    abortTransaction(memberCleanupBusy());
  }
  await tryLockAccountMemberCleanup(tx, userId);
};
