import { Result } from "better-result";

import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import { rootDb } from "@/api/db/root";
import {
  featureAccessSnapshotFromAuthorization,
  resolveCredentialMemberAdmission,
} from "@/api/lib/auth";
import { TWO_FACTOR_SETUP_REQUIRED_MESSAGE } from "@/api/lib/auth/organization-grant-guard";
import { recordTwoFactorRefusal } from "@/api/lib/auth/organization-refusal-audit";
import type { SafeId } from "@/api/lib/branded-types";
import { twoFactorRefuses } from "@/api/lib/db/two-factor-access";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { verifyTimerActivityActionKey } from "@/api/lib/push/timer-activity-devices";

/** Who a Lock Screen button acts for, once its key and membership check out. */
type TimerOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

export type TimerActivityActor = TimerOwner & { canStart: boolean };

const refused = () =>
  new HandlerError({
    status: 401,
    message: "The timer key is not valid",
    hint: "Open the app to register the phone again.",
  });

/**
 * The person a Lock Screen button key acts for, as they stand now: the key
 * must be live on the phone it was issued to, the person still a member of
 * the organization with a role that may change their time, and time billing
 * open to them there. The key is the request's only credential, so it is
 * looked up on the owner connection; nothing else is read on it.
 */
type TimerActivityKeyDependencies = {
  verifyKey?: (key: {
    deviceId: string;
    key: string;
  }) => Promise<TimerOwner | null>;
  resolveMember?: typeof resolveCredentialMemberAdmission;
  recordRefusal?: typeof recordTwoFactorRefusal;
};

export const authorizeTimerActivityKey = async (
  {
    deviceId,
    key,
  }: {
    deviceId: string;
    key: string;
  },
  {
    verifyKey = async (presented) =>
      await verifyTimerActivityActionKey(rootDb, presented),
    resolveMember = resolveCredentialMemberAdmission,
    recordRefusal = recordTwoFactorRefusal,
  }: TimerActivityKeyDependencies = {},
): Promise<Result<TimerActivityActor, HandlerError>> => {
  const actor = await verifyKey({ deviceId, key });
  if (actor === null) {
    return Result.err(refused());
  }
  // The stella phone app's own notification key, never an AI assistant.
  const member = await resolveMember({ ...actor, aiClient: "not_ai_client" });
  if (member === null || !isMemberRole(member.role)) {
    return Result.err(refused());
  }
  // The key is fine; the organization asks for two-factor first. Registering
  // the phone again would not help, so the answer says what will.
  if (twoFactorRefuses(member.twoFactorAccess)) {
    await recordRefusal({
      ...actor,
      surface: "credential_lookup",
      credential: "credential",
      request: null,
      server: null,
    });
    return Result.err(
      new HandlerError({
        status: 403,
        code: TWO_FACTOR_SETUP_REQUIRED_CODE,
        message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
      }),
    );
  }
  const billing = isFeatureEnabled(
    featureAccessSnapshotFromAuthorization({ ...actor, authorization: member }),
    "time-billing",
    actor,
  );
  if (
    !billing ||
    !hasMemberPermission(sessionMemberRole(member.role), {
      timeEntry: ["update"],
    })
  ) {
    return Result.err(
      new HandlerError({
        status: 403,
        message: "Timers are unavailable to this account",
      }),
    );
  }
  return Result.ok({
    ...actor,
    canStart: hasMemberPermission(sessionMemberRole(member.role), {
      timeEntry: ["create"],
    }),
  });
};
