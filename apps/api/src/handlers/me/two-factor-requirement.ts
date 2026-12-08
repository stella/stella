import { Result } from "better-result";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { readActiveOrganizationTwoFactorAccess } from "@/api/lib/auth";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

// Session-only: a member the active organization refuses for two-factor
// reads here what to do next, before any organization route admits them.
const config = {
  effect: "read",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies SessionHandlerConfig;

const readTwoFactorRequirement = createSafeSessionHandler(
  config,
  async function* ({ request, set, user }) {
    const access = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await readActiveOrganizationTwoFactorAccess({
            headers: request.headers,
            responseHeaders: set.headers,
            userId: user.id,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Internal server error",
            cause,
          }),
      }),
    );
    return Result.ok({ status: access.status });
  },
);

export default readTwoFactorRequirement;
