import { panic } from "better-result";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";

import { chatPlaceholderOrigins } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { holdMcpUserConnectionsOnTx } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

/** A connected service as a member reaches it now. */
export type ConnectorAccount = {
  connectionId: SafeId<"mcpUserConnection">;
  /** Changes with the connection, the account it holds and its address. A
   *  digest, since an address may carry a token. */
  sourceKey: string;
};

export const connectorAccountOf = ({
  account,
  url,
  userConnectionId,
}: {
  /** The account the connection holds (`mcpAccountOf`). */
  account: string;
  url: string;
  userConnectionId: SafeId<"mcpUserConnection">;
}): ConnectorAccount => ({
  connectionId: userConnectionId,
  sourceKey: sha256Hex(
    JSON.stringify([userConnectionId, account, new URL(url).href]),
  ),
});

type PlaceholderName = { label: string; number: number };

/** A placeholder with the value one service returned under it. */
export type PlaceholderOrigin = PlaceholderName & { value: string };

/** What one result of `account` returned. */
export type ReturnedValues = {
  account: ConnectorAccount;
  origins: readonly PlaceholderOrigin[];
};

/** Appends what a service returned, and gives back what is stored: nothing
 *  where its connection was removed. The first spelling it used stays. */
export const storePlaceholderOriginsOnTx = async ({
  account,
  origins,
  threadId,
  tx,
}: ReturnedValues & {
  threadId: SafeId<"chatThread">;
  tx: Pick<Transaction, "insert" | "select">;
}): Promise<ReturnedValues | undefined> => {
  const [connectionId] = await holdMcpUserConnectionsOnTx({
    connectionIds: [account.connectionId],
    tx,
  });
  if (connectionId === undefined) {
    return undefined;
  }
  // audit: skip — part of the turn that sends the text, which records its own event.
  await tx
    .insert(chatPlaceholderOrigins)
    .values(origins.map((origin) => ({ ...origin, ...account, threadId })))
    .onConflictDoNothing();
  return { account, origins };
};

/** Which of `placeholders` stand for a value that `account` returned. */
export const readPlaceholderOriginsOnTx = async ({
  account,
  placeholders,
  threadId,
  tx,
}: {
  account: ConnectorAccount;
  /** At least one, and no more than `chatPlaceholderOriginsPerCallMax`. */
  placeholders: readonly PlaceholderName[];
  threadId: SafeId<"chatThread">;
  tx: Pick<Transaction, "select">;
}): Promise<PlaceholderOrigin[]> => {
  const read = await readBounded(
    tx
      .select({
        label: chatPlaceholderOrigins.label,
        number: chatPlaceholderOrigins.number,
        value: chatPlaceholderOrigins.value,
      })
      .from(chatPlaceholderOrigins)
      .where(
        and(
          eq(chatPlaceholderOrigins.threadId, threadId),
          eq(chatPlaceholderOrigins.sourceKey, account.sourceKey),
          isNotNull(chatPlaceholderOrigins.connectionId),
          sql`(${chatPlaceholderOrigins.label}, ${chatPlaceholderOrigins.number}) IN (${sql.join(
            placeholders.map(
              ({ label, number }) => sql`(${label}, ${number}::bigint)`,
            ),
            sql`, `,
          )})`,
        ),
      )
      .orderBy(chatPlaceholderOrigins.label, chatPlaceholderOrigins.number),
    LIMITS.chatPlaceholderOriginsPerCallMax,
  );
  return read.type === "complete"
    ? read.rows
    : panic("A service has more than one value under a placeholder");
};

/** Gives a member's copy of their own thread what its services returned. What
 *  came through a connection removed since goes back to none. */
export const copyPlaceholderOriginsOnTx = async ({
  from,
  to,
  tx,
}: {
  from: SafeId<"chatThread">;
  to: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const named = await tx
    .selectDistinct({ id: chatPlaceholderOrigins.connectionId })
    .from(chatPlaceholderOrigins)
    .where(eq(chatPlaceholderOrigins.threadId, from));
  const connectionIds = await holdMcpUserConnectionsOnTx({
    connectionIds: named.flatMap(({ id }) => (id === null ? [] : [id])),
    tx,
  });
  if (connectionIds.length === 0) {
    return;
  }
  // audit: skip — part of the fork, which records its own event.
  await tx.insert(chatPlaceholderOrigins).select(
    tx
      .select({
        threadId: sql<SafeId<"chatThread">>`${to}::uuid`.as("thread_id"),
        label: chatPlaceholderOrigins.label,
        number: chatPlaceholderOrigins.number,
        sourceKey: chatPlaceholderOrigins.sourceKey,
        connectionId: chatPlaceholderOrigins.connectionId,
        value: chatPlaceholderOrigins.value,
        createdAt: chatPlaceholderOrigins.createdAt,
      })
      .from(chatPlaceholderOrigins)
      .where(
        and(
          eq(chatPlaceholderOrigins.threadId, from),
          inArray(chatPlaceholderOrigins.connectionId, connectionIds),
        ),
      ),
  );
};
