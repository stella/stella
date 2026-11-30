import type { AccountSsoSignInResponse } from "@stll/api-contract/sso";

import { rootDb } from "@/api/db/root";
import type { SafeId } from "@/api/lib/branded-types";
import { readAccountSsoSignIn } from "@/api/lib/db/sso-management";

/**
 * How SSO shapes one account's sign-in, read across every organization the
 * account belongs to (no single organization scope covers it).
 */
export const readUserSsoSignIn = async (params: {
  userId: SafeId<"user">;
}): Promise<AccountSsoSignInResponse> =>
  await readAccountSsoSignIn(rootDb, params);
