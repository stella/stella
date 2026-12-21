import { Result, TaggedError } from "better-result";

import { fetchSession } from "@/lib/auth-queries";

/**
 * A settings write is bound to the organization whose settings page it was
 * submitted from. When the session's active organization is a different one
 * by the time the write would be sent (an organization switch in this or
 * another tab), the write is not sent and fails with this error.
 */
export class SettingsOrganizationChangedError extends TaggedError(
  "SettingsOrganizationChangedError",
)<{
  message: string;
  submittedOrganizationId: string;
}> {}

/**
 * Re-reads the organization the server resolves for this session right
 * before a write is sent, past the session cookie cache.
 */
export const checkSettingsOrganization = async (
  submittedOrganizationId: string,
): Promise<Result<void, SettingsOrganizationChangedError>> => {
  const session = await fetchSession({ bypassCookieCache: true });
  return session?.session.activeOrganizationId === submittedOrganizationId
    ? Result.ok()
    : Result.err(
        new SettingsOrganizationChangedError({
          message:
            "The active organization changed before this settings write was sent.",
          submittedOrganizationId,
        }),
      );
};
