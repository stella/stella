import { Result } from "better-result";

import { readUserSsoSignIn } from "@/api/db/root";
import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";

// Session-only: the account's own sign-in settings read it, including while
// an organization that requires SSO refuses the current session.
const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies SessionHandlerConfig;

const readSsoSignIn = createSafeSessionHandler(
  config,
  async function* ({ user }) {
    return Result.ok(
      yield* Result.ok(await readUserSsoSignIn({ userId: user.id })),
    );
  },
);

export default readSsoSignIn;
