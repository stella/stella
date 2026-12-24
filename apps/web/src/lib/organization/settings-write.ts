import { Result, TaggedError } from "better-result";

import { readPageMember } from "@/lib/account/page-member";

/**
 * A settings write is bound to the organization whose settings page it was
 * submitted from. A write that waited while this tab opened another one is not
 * sent and fails with this error.
 */
export class SettingsOrganizationChangedError extends TaggedError(
  "SettingsOrganizationChangedError",
)<{
  message: string;
  submittedOrganizationId: string;
}> {}

/**
 * Whether the page still shows the organization a write was submitted from,
 * asked right before the write is sent. An organization another tab opened is
 * the server's to refuse: the request names the page's (`sessionFetch`).
 */
export const checkSettingsOrganization = (
  submittedOrganizationId: string,
): Result<void, SettingsOrganizationChangedError> => {
  const page = readPageMember();
  // Before a session is read the page shows nobody, and none was left either.
  return page === null || page.organizationId === submittedOrganizationId
    ? Result.ok()
    : Result.err(
        new SettingsOrganizationChangedError({
          message:
            "The active organization changed before this settings write was sent.",
          submittedOrganizationId,
        }),
      );
};
