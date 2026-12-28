import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { authClient } from "@/lib/auth-client";
import type { Role } from "@/lib/auth-client";
import { toAuthClientError } from "@/lib/errors/auth";
import {
  isNativeFetchFailure,
  isNativeFetchTimeout,
} from "@/lib/errors/native-fetch-failure";
import { resourceMutation } from "@/lib/workspace-realtime";

/** What became of one address, as far as the server has said. */
export type InviteOutcome =
  | { type: "waiting" }
  | { type: "sending" }
  | { type: "invited" }
  | { type: "alreadyInvited" }
  | { type: "alreadyMember" }
  /** The address itself is not taken; asking again gets the same answer. */
  | { type: "refused"; reason: string }
  /** Turned down for now, for a reason that can pass. */
  | { type: "failed"; reason: string }
  /** No answer came, so the invitation may or may not exist. */
  | { type: "unconfirmed" }
  /** Never asked for, because an earlier answer stopped the list. */
  | { type: "notSent" };

export type InviteOutcomes = ReadonlyMap<string, InviteOutcome>;

const addressesWith = (
  outcomes: InviteOutcomes,
  types: readonly InviteOutcome["type"][],
): string[] =>
  [...outcomes].flatMap(([email, { type }]) =>
    types.includes(type) ? [email] : [],
  );

/** The addresses worth another try as they are. The server refuses a second
 *  invitation to an address that has one. */
export const retryableAddresses = (outcomes: InviteOutcomes): string[] =>
  addressesWith(outcomes, ["failed", "unconfirmed", "notSent"]);

/** The addresses that have to be put right before they can be invited. */
export const refusedAddresses = (outcomes: InviteOutcomes): string[] =>
  addressesWith(outcomes, ["refused"]);

/** Everyone who may still be without an invitation. */
export const unsentAddresses = (outcomes: InviteOutcomes): string[] =>
  addressesWith(outcomes, ["refused", "failed", "unconfirmed", "notSent"]);

type InviteAnswer = { outcome: InviteOutcome; goesOn: boolean };

const ADDRESS_REFUSALS: ReadonlySet<string | undefined> = new Set([
  "DISPOSABLE_EMAIL_NOT_ALLOWED",
  "INVALID_EMAIL",
  "account_access_unavailable",
]);

// These hold for the rest of the list as well: signed out, too many requests,
// or no right or no room to invite anyone. Any other refusal is one person's.
const STOPPING_STATUSES: ReadonlySet<number> = new Set([401, 429]);
const STOPPING_CODES: ReadonlySet<string | undefined> = new Set([
  "INVITATION_LIMIT_REACHED",
  "YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION",
  "YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE",
  "organization_access_state_required",
  "organization_member_capacity_reached",
]);

const inviteOne = async (
  email: string,
  role: Role,
  onError: (error: unknown) => void,
): Promise<InviteAnswer> => {
  const sent = await Result.tryPromise(
    async () => await authClient.organization.inviteMember({ email, role }),
  );
  if (Result.isError(sent)) {
    const { cause } = sent.error;
    if (!isNativeFetchFailure(cause) && !isNativeFetchTimeout(cause)) {
      onError(cause);
    }
    return { goesOn: false, outcome: { type: "unconfirmed" } };
  }
  const { error } = sent.value;
  if (error === null) {
    return { goesOn: true, outcome: { type: "invited" } };
  }
  if (error.code === "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION") {
    return { goesOn: true, outcome: { type: "alreadyMember" } };
  }
  if (error.code === "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION") {
    return { goesOn: true, outcome: { type: "alreadyInvited" } };
  }
  const refusal = toAuthClientError(error);
  onError(refusal);
  // The server failed while inviting, so the invitation may exist.
  if (error.status >= 500) {
    return { goesOn: true, outcome: { type: "unconfirmed" } };
  }
  return {
    goesOn:
      !STOPPING_STATUSES.has(error.status) && !STOPPING_CODES.has(error.code),
    outcome: {
      reason: refusal.message,
      type: ADDRESS_REFUSALS.has(error.code) ? "refused" : "failed",
    },
  };
};

type SendInvitationsOptions = {
  emails: readonly string[];
  role: Role;
  onError: (error: unknown) => void;
  onProgress?: (outcomes: InviteOutcomes) => void;
};

/**
 * Invites each address in turn, never two at once: the sign-in service counts
 * requests, and a refusal that holds for everyone ends the list early.
 */
const sendInvitations = async ({
  emails,
  role,
  onError,
  onProgress,
}: SendInvitationsOptions): Promise<InviteOutcomes> => {
  const outcomes = new Map<string, InviteOutcome>(
    emails.map((email) => [email, { type: "waiting" }]),
  );
  const tell = (email: string, outcome: InviteOutcome) => {
    outcomes.set(email, outcome);
    onProgress?.(new Map(outcomes));
  };
  let goesOn = true;
  for (const email of outcomes.keys()) {
    if (!goesOn) {
      tell(email, { type: "notSent" });
      continue;
    }
    tell(email, { type: "sending" });
    const answer = await inviteOne(email, role, onError);
    ({ goesOn } = answer);
    tell(email, answer.outcome);
  }
  return outcomes;
};

/** Sends a list of invitations and reads the organization's people again. */
export const invitationsMutation = (queryClient: QueryClient) =>
  resourceMutation({
    mutation: "inviteMembers",
    queryClient,
    scope: { type: "organization" },
    mutationFn: sendInvitations,
  });
