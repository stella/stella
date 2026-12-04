import { Result } from "better-result";

import { authClient } from "@/lib/auth-client";

/**
 * The method name better-auth left in this browser's cookie. Reading cookies
 * can throw where storage is blocked (sandboxed frames); then nothing is
 * emphasised.
 */
export const readLastUsedLoginMethod = (): string | null =>
  Result.try(() => authClient.getLastUsedLoginMethod()).unwrapOr(null);
