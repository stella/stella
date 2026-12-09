import { createAuthEndpoint } from "@better-auth/core/api";
import type { BetterAuthPlugin } from "better-auth";
import * as v from "valibot";

/**
 * Server-only: the one way an auto-connect assertion's person becomes an
 * account, for an address on a domain the organization verified, when the
 * organization admits new members.
 */
export const AUTO_CONNECT_CREATE_USER_PATH = "/auto-connect/create-user";

/** The identity method the account-creation hooks see for these accounts. */
export const AUTO_CONNECT_IDENTITY_METHOD = "auto-connect";

export const createAutoConnectUserPlugin = () =>
  ({
    id: "auto-connect-provisioning",
    endpoints: {
      // A path, so the user hook can recognise this creation, and
      // SERVER_ONLY, so the HTTP router never registers it.
      createAutoConnectUser: createAuthEndpoint(
        AUTO_CONNECT_CREATE_USER_PATH,
        {
          method: "POST",
          body: v.object({
            email: v.pipe(v.string(), v.maxLength(320), v.email()),
          }),
          metadata: { SERVER_ONLY: true },
        },
        async ({ body: { email }, context }) =>
          await context.internalAdapter.createUser(
            {
              email,
              // No name is asserted; the address's local part stands in
              // until the person sets their own.
              name: email.slice(0, email.lastIndexOf("@")),
              emailVerified: true,
            },
            { method: AUTO_CONNECT_IDENTITY_METHOD },
          ),
      ),
    },
  }) satisfies BetterAuthPlugin;
