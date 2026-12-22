import { Result } from "better-result";
import * as v from "valibot";

import { ORGANIZATION_LEAVE_REFUSAL_CODE } from "@stll/api-contract/error";

import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { appendSetCookieHeaders } from "@/api/http/context";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { getAuth } from "@/api/lib/auth";
import { leaveOrganization } from "@/api/lib/auth/organization-member-removal";
import { authProviderIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { requireRequestExceptionScope } from "@/api/lib/observability/request-context";

const LEFT_SESSION_REFRESH_FAILED = failureSink({
  event: "organization_leave.session_refresh_failed",
  expected: [],
});

const config = {
  effect: "write",
  contract: "patch",
  // Other members' lists lose the person who left.
  realtime: organizationRealtimeUpdates,
  description:
    "Leave the active organization. Ends the caller's own membership, access and credentials there; their open tasks stay without an assignee. The only owner cannot leave.",
  // permissions-exempt: ends only the caller's own membership, and every role,
  // external members included, may leave.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  // Leaving is the signed-in person's own decision in the web app.
  mcp: { type: "internal", reason: "account_lifecycle" },
  // Confirms which organization the person was shown; it selects nothing.
  body: v.object({ expectedOrganizationId: authProviderIdSchema }),
  aggregateMutation: {
    type: "independent",
    reason:
      "The shared membership removal locks the member's matters, membership and assignments in one audited transaction.",
  },
} satisfies HandlerConfig;

const leaveActiveOrganization = createSafeRootHandler(
  config,
  async function* ({ body, session, user, request, set }) {
    if (session.id === null) {
      return Result.err(
        new HandlerError({
          status: 403,
          code: "permission_denied",
          message: "Sign in to stella in a browser to leave an organization.",
        }),
      );
    }
    if (body.expectedOrganizationId !== session.activeOrganizationId) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: ORGANIZATION_LEAVE_REFUSAL_CODE.organizationChanged,
          message:
            "The active organization changed. Reload the page, then try again.",
        }),
      );
    }
    yield* Result.await(
      leaveOrganization({
        organizationId: session.activeOrganizationId,
        userId: user.id,
        sessionId: session.id,
      }),
    );
    // The browser's cached session still names the organization just left.
    const refreshed = await Result.tryPromise(
      async () =>
        await getAuth().api.getSession({
          headers: request.headers,
          query: { disableCookieCache: true },
          returnHeaders: true,
        }),
    );
    if (Result.isError(refreshed)) {
      // The departure is committed; every request still checks membership live.
      observeFailure(refreshed.error, {
        sink: LEFT_SESSION_REFRESH_FAILED,
        scope: requireRequestExceptionScope(request),
        ctx: { organizationId: session.activeOrganizationId },
        request,
      });
    } else {
      appendSetCookieHeaders(set.headers, refreshed.value.headers);
    }
    return Result.ok({ organizationId: session.activeOrganizationId });
  },
);

export default leaveActiveOrganization;
