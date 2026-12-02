import { Result } from "better-result";

import { SECURITY_EMAIL_LOG_RETENTION_DAYS } from "@stll/api-contract/security-email-log";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { listRecentSecurityEmailsForUser } from "@/api/lib/auth";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "read",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "account_lifecycle" },
} satisfies SessionHandlerConfig;

export default createSafeSessionHandler(config, async function* ({ user }) {
  const items = yield* Result.await(
    Result.tryPromise({
      try: async () => await listRecentSecurityEmailsForUser(user.id),
      catch: (cause) =>
        new HandlerError({
          status: 500,
          message: "Could not read security email history",
          cause,
        }),
    }),
  );
  return Result.ok({
    items,
    retentionDays: SECURITY_EMAIL_LOG_RETENTION_DAYS,
  });
});
