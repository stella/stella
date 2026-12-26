import { Result } from "better-result";

import { authClient } from "@/lib/auth-client";
import type { Role } from "@/lib/auth-client";
import { toAuthClientError } from "@/lib/errors/auth";
import {
  isNativeFetchFailure,
  isNativeFetchTimeout,
} from "@/lib/errors/native-fetch-failure";

/** What became of one address, as far as the server has said. */
export type InviteOutcome =
  | { type: "waiting" }
  | { type: "sending" }
  | { type: "invited" }
  | { type: "alreadyInvited" }
  | { type: "alreadyMember" }
  | { type: "refused"; reason: string }
  /** No answer came, so the invitation may or may not exist. */
  | { type: "unconfirmed" }
  /** Never asked for, because an earlier answer stopped the list. */
  | { type: "notSent" };

export type InviteOutcomes = ReadonlyMap<string, InviteOutcome>;

/** The addresses worth another try. The server refuses a second invitation to
 *  the same address, so none of these can receive two. */
export const unsentAddresses = (outcomes: InviteOutcomes): string[] =>
  [...outcomes].flatMap(([email, { type }]) =>
    type === "refused" || type === "unconfirmed" || type === "notSent"
      ? [email]
      : [],
  );

type InviteAnswer = { outcome: InviteOutcome; goesOn: boolean };

// These hold for the rest of the list as well: too many requests, or no right
// or no room to invite anyone.
const STOPPING_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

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
    goesOn: !STOPPING_STATUSES.has(error.status),
    outcome: { reason: refusal.message, type: "refused" },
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
export const sendInvitations = async ({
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
