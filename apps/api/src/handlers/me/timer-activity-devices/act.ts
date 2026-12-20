import { Result } from "better-result";
import * as v from "valibot";

import {
  timerActionSchemaFor,
  timerActivityDeviceParamsSchema,
} from "@stll/api-contract/timer-activity";

import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import type { TokenHandlerConfig, VerifyCaller } from "@/api/lib/api-handlers";
import { createAuditRecorder } from "@/api/lib/audit-log";
import {
  startOwnedTimer,
  timerStateTransition,
} from "@/api/lib/billing/time-timers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeTimerActivityKey } from "@/api/lib/push/timer-activity-actions";
import type { TimerActivityActor } from "@/api/lib/push/timer-activity-actions";
import { createRootMembershipSafeDb } from "@/api/lib/root-scoped-db";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "native_device" },
  params: timerActivityDeviceParamsSchema,
  body: timerActionSchemaFor(resourceIdSchema("timeTimer")),
  aggregateMutation: {
    type: "independent",
    reason:
      "Starts, pauses or resumes one of the key holder's own timers under their timer owner lock, as the timer routes do; no aggregate spans other rows.",
  },
} satisfies TokenHandlerConfig;

const BEARER_PREFIX = "Bearer ";

/**
 * The key a Lock Screen button sends, checked against the phone it was
 * issued to, and the person's membership as it stands now, before anything
 * else is read from the request.
 */
const verifyTimerKey: VerifyCaller<TimerActivityActor> = async ({
  request,
  params,
}) => {
  const authorization = request.headers.get("authorization") ?? "";
  const device = v.safeParse(timerActivityDeviceParamsSchema, params);
  if (!authorization.startsWith(BEARER_PREFIX) || !device.success) {
    return Result.err(
      new HandlerError({ status: 401, message: "The timer key is not valid" }),
    );
  }
  return await authorizeTimerActivityKey({
    deviceId: device.output.deviceId,
    key: authorization.slice(BEARER_PREFIX.length),
  });
};

/**
 * `POST /v1/me/timer-activity-devices/:deviceId/actions`: a phone
 * button starting, pausing or resuming the person's own timer, sent by the phone's
 * native side without a session. The change is the one the timer's own
 * pause and resume make, on the person's own membership-scoped connection,
 * audited as theirs.
 */
const actOnTimer = createSafeTokenHandler(
  config,
  verifyTimerKey,
  async function* ({ body, caller, request }) {
    const context = {
      safeDb: createRootMembershipSafeDb(caller),
      session: { activeOrganizationId: caller.organizationId },
      user: { id: caller.userId },
      recordAuditEvent: createAuditRecorder({
        organizationId: caller.organizationId,
        userId: caller.userId,
        workspaceId: null,
        request,
        server: null,
      }),
    };
    if (body.action === "start") {
      if (!caller.canStart) {
        return Result.err(
          new HandlerError({
            status: 403,
            code: "permission_denied",
            message: "Timer creation is unavailable to this account",
          }),
        );
      }
      return yield* startOwnedTimer({ ...context, body: {} });
    }
    return yield* timerStateTransition(
      body.action === "pause" ? "paused" : "running",
    )({ ...context, params: { id: body.timerId } });
  },
);

export default actOnTimer;
