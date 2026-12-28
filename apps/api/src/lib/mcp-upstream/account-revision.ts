import { sql } from "drizzle-orm";

import { mcpUserConnections } from "@/api/db/schema";

/**
 * What a write that connects a member again stores as the account's revision.
 * A member has one connection per connector, so another account keeps the row
 * and its id: the revision tells the accounts apart. A token refresh or a new
 * status stays with the account and does not raise it.
 */
export const nextMcpAccountRevision = () =>
  sql`${mcpUserConnections.accountRevision} + 1`;
