import { panic, Result } from "better-result";

import { ORGANIZATION_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";
import { isOrganizationRoleName } from "@stll/permissions/role-grants";

import { toAuthClientError } from "@/lib/errors/auth";
import { readQueryResult } from "@/lib/errors/query-result";

const HTTP_NOT_FOUND = 404;
const INVITATION_NOT_FOUND_CODE = "INVITATION_NOT_FOUND";

/** The answers where the next step is signing in differently. */
export const INVITATION_REFUSALS = {
  [ORGANIZATION_SIGN_IN_REQUIRED_CODE]: {
    title: "session.sso.different",
    nextStep: "session.sso.invitation",
  },
  EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION: {
    title: "auth.invitation.unverifiedTitle",
    nextStep: "auth.invitation.verifyEmailHint",
  },
  YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION: {
    title: "auth.invitation.otherAddressTitle",
    nextStep: "auth.invitation.wrongAccountHint",
  },
} as const;

export type InvitationRefusalCode = keyof typeof INVITATION_REFUSALS;

const isInvitationRefusalCode = (
  code: string | undefined,
): code is InvitationRefusalCode =>
  code !== undefined && Object.hasOwn(INVITATION_REFUSALS, code);

/** An invitation this account may answer, why the server refused to show it, or nothing to show. */
export const loadInvitationView = async (invitationId: string) => {
  const { authClient } = await import("@/lib/auth-client");
  const { data, error } = await authClient.organization.getInvitation({
    query: { id: invitationId },
  });

  if (isInvitationRefusalCode(error?.code)) {
    return { type: "refused", code: error.code } as const;
  }

  if (
    error &&
    error.status !== HTTP_NOT_FOUND &&
    error.code !== INVITATION_NOT_FOUND_CODE
  ) {
    readQueryResult(Result.err(toAuthClientError(error)));
  }

  if (data?.status !== "pending") {
    return { type: "missing" } as const;
  }

  // The client types the role without validating the response; the sentence
  // naming it has a branch per known role only.
  if (!isOrganizationRoleName(data.role)) {
    return panic(
      `Invitation carries an unknown organization role: ${String(data.role)}`,
    );
  }

  return { type: "invitation", invitation: data } as const;
};

/** Whether the account is in no organization yet, so joining this one is also
 *  its first look at stella. */
export const isInNoOrganization = async (): Promise<boolean> => {
  const { authClient } = await import("@/lib/auth-client");
  const { data, error } = await authClient.organization.list();
  if (error) {
    readQueryResult(Result.err(toAuthClientError(error)));
  }
  return (data ?? panic("A successful list carries its rows")).length === 0;
};
