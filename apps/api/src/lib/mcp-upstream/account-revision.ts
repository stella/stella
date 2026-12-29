import { sql } from "drizzle-orm";

import { mcpUserConnections } from "@/api/db/schema";

/**
 * What a write that connects a member again stores as the account's revision.
 * A member has one connection per connector, so another account keeps the row
 * and its id: the revision tells the accounts apart. A new status stays with
 * the account, and so does a refreshed token, unless the one before it was
 * not known to be the account's (`holdsKnownMcpAccount`).
 */
export const nextMcpAccountRevision = () =>
  sql`${mcpUserConnections.accountRevision} + 1`;

type StoredAccount = {
  accountCredentialIv: Buffer | null;
  accountRevision: number;
  accessTokenIv: Buffer | null;
  staticTokenIv: Buffer | null;
};

/** Whether the stored credential is the one its account is known to hold. */
export const holdsKnownMcpAccount = ({
  accountCredentialIv,
  accessTokenIv,
  staticTokenIv,
}: Omit<StoredAccount, "accountRevision">): boolean => {
  const credentialIv = accessTokenIv ?? staticTokenIv;
  return credentialIv === null || accountCredentialIv === null
    ? credentialIv === accountCredentialIv
    : credentialIv.equals(accountCredentialIv);
};

/**
 * Names the account a connection holds. A credential whose writer did not say
 * that it stays with the account counts as another account for as long as it
 * is stored.
 */
export const mcpAccountOf = (stored: StoredAccount): string => {
  const { accountRevision, accessTokenIv, staticTokenIv } = stored;
  return holdsKnownMcpAccount(stored)
    ? String(accountRevision)
    : `${String(accountRevision)}:${(accessTokenIv ?? staticTokenIv)?.toString("hex") ?? "none"}`;
};
