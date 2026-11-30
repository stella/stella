import { Result } from "better-result";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { readUserSsoSignIn } from "@/api/lib/auth/account-sso-sign-in";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

// Session-only: the account's own sign-in settings read it, including while
// an organization that requires SSO refuses the current session.
const config = {
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies SessionHandlerConfig;

const readSsoSignIn = createSafeSessionHandler(
  config,
  async function* ({ user }) {
    const signIn = yield* Result.await(
      Result.tryPromise({
        try: async () => await readUserSsoSignIn({ userId: user.id }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Internal server error",
            cause,
          }),
      }),
    );
    return Result.ok(signIn);
  },
);

export default readSsoSignIn;
