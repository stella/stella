import { Result } from "better-result";
import * as v from "valibot";

import type { PermissionInput } from "@stll/permissions";
import { Temporal, todayFor } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { MemberCaller } from "@/api/lib/auth/member-caller";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readOrganizationTimeZone } from "@/api/lib/organization-time-zone";
import { hasManagementPermission } from "@/api/lib/permission-authorization";
import { readMonthlyActivity } from "@/api/lib/usage/monthly-activity";
import { readMonthlyModels } from "@/api/lib/usage/monthly-models";
import type { ActivityReader } from "@/api/lib/usage/visible-activity";

const management = {
  organizationSettings: ["update"],
} satisfies PermissionInput;
const querySchema = v.strictObject({
  month: v.pipe(
    v.string(),
    v.maxLength(7),
    v.check((month) => !month.startsWith("0000")),
    v.regex(/^[0-9]{4}-(?:0[1-9]|1[0-2])$/u),
  ),
});
const readActivity = (audience: "organization" | "self") =>
  async function* ({
    getActiveWorkspaceIds,
    memberRole,
    query,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }: MemberCaller & { query: v.InferOutput<typeof querySchema> }) {
    if (
      audience === "organization" &&
      !hasManagementPermission(memberRole, management)
    ) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "Organization administrator access required.",
        }),
      );
    }
    const activeWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const zone = await readOrganizationTimeZone(
          tx,
          session.activeOrganizationId,
        );
        const reader = {
          organizationId: session.activeOrganizationId,
          activeWorkspaceIds,
          month: Temporal.PlainYearMonth.from(query.month),
          zone,
          today: todayFor(zone, Temporal.Now.instant()),
          audience:
            audience === "self"
              ? { type: "self", userId: user.id }
              : { type: "organization" },
        } satisfies ActivityReader;
        const report = await readMonthlyActivity(tx, reader);
        if (audience === "self") {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.ACCESS,
            resourceType: AUDIT_RESOURCE_TYPE.USAGE_EVENT,
            resourceId: user.id,
            metadata: { operation: "usage.monthly.self", month: query.month },
          });
        }
        if (report.type === "withheld") {
          return report;
        }
        return { ...report, models: await readMonthlyModels(tx, reader) };
      }),
    );
    return Result.ok(result);
  };

export const getOrganizationActivity = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "Read aggregate monthly AI activity on shared matters as an organization administrator.",
    permissions: management,
    accountAccess: ACCOUNT_ACCESS.standard,
    access: "read",
    mcp: { type: "internal", reason: "hosted_billing" },
    query: querySchema,
  },
  readActivity("organization"),
);

export const getOwnActivity = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    description: "Read your own monthly AI activity on visible matters.",
    permissions: { chat: ["create"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    access: "read",
    mcp: { type: "internal", reason: "hosted_billing" },
    query: querySchema,
  },
  readActivity("self"),
);
