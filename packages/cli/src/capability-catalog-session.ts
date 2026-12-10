// The capability catalog this process built its commands from. One CLI
// process resolves one command tree, so one catalog digest rides on every
// capability call it makes: generated commands, `capability read`/`write`
// and batch items alike. The server refuses a call whose digest is not the
// caller's current catalog.

type BoundCapabilityCatalog =
  | {
      readonly status: "bound";
      readonly digest: string;
      /** Forget cached state that would rebuild the same stale commands. */
      readonly discard: () => Promise<void>;
    }
  | { readonly status: "unavailable"; readonly reason: string };

let bound: BoundCapabilityCatalog = {
  status: "unavailable",
  reason: "this command did not read the server's capability catalog",
};

export const bindCapabilityCatalog = (
  catalog: BoundCapabilityCatalog,
): void => {
  bound = catalog;
};

export const boundCapabilityCatalog = (): BoundCapabilityCatalog => bound;

/** Why no catalog was read, when the server gave no reason of its own. */
export const capabilityCatalogUnreadReason = ({
  localBatchValidation,
  signedIn,
}: {
  localBatchValidation: boolean;
  signedIn: boolean;
}): string => {
  if (localBatchValidation) {
    return "a dry run reads nothing from the server";
  }
  return signedIn
    ? "the server's capability catalog could not be read"
    : "you are not signed in to a server";
};

/** The refusal for a capability call made without a catalog. */
export const capabilityCatalogMissingMessage = (reason: string): string =>
  `Capability commands run against the server's capability catalog, and ${reason}. Check the connection and that you are signed in ('stella auth login'), then run the command again.`;
