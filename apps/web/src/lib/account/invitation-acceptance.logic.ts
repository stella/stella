import { Result } from "better-result";

type InvitationAcceptanceOptions = {
  accepted: boolean;
  accept: () => Promise<Result<void, Error>>;
  recordAccepted: () => void;
  activate: () => Promise<Result<void, Error>>;
  refreshSession: () => Promise<Result<void, Error>>;
  leaveInvitation: () => Promise<void>;
  invalidateSession: () => Promise<Result<void, Error>>;
};

/** Resume after acceptance if the session handoff failed on a previous try. */
export const completeInvitationAcceptance = async ({
  accepted,
  accept,
  recordAccepted,
  activate,
  refreshSession,
  leaveInvitation,
  invalidateSession,
}: InvitationAcceptanceOptions): Promise<Result<void, Error>> => {
  if (!accepted) {
    const acceptance = await accept();
    if (Result.isError(acceptance)) {
      return acceptance;
    }
    // The server consumed the invitation even if the remaining steps fail.
    recordAccepted();
  }

  const activation = await activate();
  if (Result.isError(activation)) {
    return activation;
  }
  const refreshed = await refreshSession();
  if (Result.isError(refreshed)) {
    return refreshed;
  }
  // The destination reads the cached session. Invalidating the router first
  // would also reload the now-consumed invitation.
  await leaveInvitation();
  return await invalidateSession();
};
