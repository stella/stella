import type { AuditExecutionContext } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * Who the audit log names for everything an account deletion does: the person
 * who deleted the account, and what set it off. Every step records with this,
 * so its entries read as one operation of theirs.
 */
export const accountDeletionAudit = (userId: SafeId<"user">) =>
  ({
    userId,
    execution: {
      performer: { type: "user", id: userId },
      trigger: { type: "system", source: "account_deletion" },
    },
  }) as const satisfies {
    userId: SafeId<"user">;
    execution: AuditExecutionContext;
  };
