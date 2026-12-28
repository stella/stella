import { Result } from "better-result";

import { classifyFailure, readFailureBrand } from "@stll/errors";

import { professionalUseResponse } from "@/api/handlers/me/professional-use";
import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import {
  declaredOrganizationScope,
  readActiveOrganizationTwoFactorAccess,
} from "@/api/lib/auth";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

// Session-only: a member the active organization refuses for two-factor
// reads here what to do next, before any organization route admits them.
const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  sessionScope: "active-organization",
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies SessionHandlerConfig;

const readTwoFactorRequirement = createSafeSessionHandler(
  config,
  async function* ({ sessionScope, user }) {
    const access = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await readActiveOrganizationTwoFactorAccess({
            userId: user.id,
            scope: declaredOrganizationScope(sessionScope),
          }),
        // The member's organization state could not be read; a cause that
        // names its own failure (a lost connection, a deadline) keeps it.
        catch: (cause) =>
          classifyFailure(
            new HandlerError({
              status: 500,
              message: "Could not read the two-factor requirement. Try again.",
              cause,
            }),
            readFailureBrand(cause)?.reason ?? "organization_state_unreadable",
          ),
      }),
    );
    return Result.ok({
      status: access.status,
      ...(access.professionalUse === undefined
        ? {}
        : { professionalUse: professionalUseResponse(access.professionalUse) }),
      ...(access.role === undefined ? {} : { role: access.role }),
    });
  },
);

export default readTwoFactorRequirement;
