import { Result } from "better-result";

import { TokenError } from "./errors";
import { readAccessTokenIdentity } from "./id-token";
import type { AccessTokenSource } from "./session";

/**
 * A source for what was recorded in one organization: every token it hands
 * out is checked to be this person's there, so nothing leaves for another.
 * With `bound` null the organization is not known yet, and the session's own
 * counts once it is.
 *
 * Whatever sends dictated words or a matter's names goes through one
 * (`state/dictation`).
 */
export const withinOrganization = (
  source: AccessTokenSource,
  bound: string | null,
): AccessTokenSource => ({
  ...source,
  accessToken: async () => {
    const token = await source.accessToken();
    if (token.isErr()) {
      return token;
    }
    const session = source.session();
    const expected = bound ?? session?.organizationId;
    const identity = readAccessTokenIdentity(token.value);
    const same =
      identity === undefined
        ? expected === undefined
        : identity.userId === session?.userId &&
          (expected === undefined || identity.organizationId === expected);
    return same
      ? token
      : Result.err(
          new TokenError({
            message: "The access token is for another organization",
            otherOrganization: true,
          }),
        );
  },
});
