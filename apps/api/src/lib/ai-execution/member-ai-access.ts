import { panic, Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import {
  memberAIAccessError,
  memberAssignmentRequiredError,
  storedAIConfigUnreadableError,
} from "@/api/lib/ai-config-response";
import type { SafeId } from "@/api/lib/branded-types";
import {
  DEFAULT_MANAGED_AI_RESIDENCY,
  type ManagedAIResidency,
} from "@/api/lib/chat/ai-data-policy";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { memberMayUseAI } from "@/api/lib/usage/member-capacity";

const MEMBER_SEAT_READ_FAILED = failureSink({
  event: "ai.member_seat.read_failed",
  expected: [],
});

type MemberAIAccessOptions = {
  organizationId: SafeId<"organization">;
  orgAIConfigStatus: OrgAIConfigStatus;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

/**
 * A member the organization does not admit to AI work runs none anywhere, on
 * their own computer either. Settings that could not be read say nothing about
 * the member, so the seat is then read by itself; one that cannot be read
 * admits nobody.
 */
export const requireMemberAIAccess = async ({
  organizationId,
  orgAIConfigStatus,
  safeDb,
  userId,
}: MemberAIAccessOptions): Promise<Result<void, HandlerError>> => {
  switch (orgAIConfigStatus) {
    case ORG_AI_CONFIG_STATUS.ok:
    case ORG_AI_CONFIG_STATUS.ownKeyRequired:
    case ORG_AI_CONFIG_STATUS.memberAssignmentRequired: {
      const refused = memberAIAccessError(orgAIConfigStatus);
      return refused === null ? Result.ok(undefined) : Result.err(refused);
    }
    case ORG_AI_CONFIG_STATUS.unreadable: {
      const admitted = await safeDb(
        async (tx) => await memberMayUseAI(tx, organizationId, userId),
      );
      if (Result.isError(admitted)) {
        observeFailure(admitted.error, {
          sink: MEMBER_SEAT_READ_FAILED,
          ctx: { organizationId },
        });
        return Result.err(storedAIConfigUnreadableError());
      }
      return admitted.value
        ? Result.ok(undefined)
        : Result.err(memberAssignmentRequiredError());
    }
    default:
      orgAIConfigStatus satisfies never;
      return panic("Unhandled organization AI settings status");
  }
};

/** The organization's AI settings, for work the member's computer may do. */
export type AIWorkSettings = {
  orgAIConfig: OrgAIConfig | null;
  orgAIConfigStatus: OrgAIConfigStatus;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
};

/**
 * Settings that could not be read keep work off stella's models, never off
 * the member's computer. Their status bars every cloud model
 * (`readCloudSide`), so the preferences only such a model would follow take
 * the defaults and reach none.
 */
export const aiWorkSettings = (
  settings: Readonly<OrgSettingsForAuth>,
): AIWorkSettings =>
  settings.orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable
    ? {
        orgAIConfig: null,
        orgAIConfigStatus: settings.orgAIConfigStatus,
        managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
        promptCachingEnabled: false,
      }
    : settings;
