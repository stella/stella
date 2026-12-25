import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_LAST_RUN_ON_ORIGIN,
  type ChatLastRunOn,
  chatLastRunOnSchema,
  type ChatLastRunOnUpdate,
} from "@stll/api-contract/chat-run-target";

import { chatRunOnUserChoices } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { RunOwner } from "@/api/lib/desktop-runner/store";

const ownRow = ({ organizationId, userId }: RunOwner) =>
  and(
    eq(chatRunOnUserChoices.organizationId, organizationId),
    eq(chatRunOnUserChoices.userId, userId),
  );

/** A place no chat can run on any more reads as none chosen. */
const lastRunOnOf = (
  row: { lastRunOn: unknown } | undefined,
): ChatLastRunOn | null => {
  const parsed = v.safeParse(chatLastRunOnSchema, row?.lastRunOn);
  return parsed.success ? parsed.output : null;
};

/** The member's last Run on choice in the organization; null: never chose. */
export const readChatLastRunOn = async (
  tx: Transaction,
  owner: RunOwner,
): Promise<ChatLastRunOn | null> =>
  lastRunOnOf(
    (
      await tx
        .select({ lastRunOn: chatRunOnUserChoices.lastRunOn })
        .from(chatRunOnUserChoices)
        .where(ownRow(owner))
        .limit(1)
    ).at(0),
  );

type WriteChatLastRunOnOptions = {
  tx: Transaction;
  owner: RunOwner;
  update: ChatLastRunOnUpdate;
  recordAuditEvent: AuditRecorder;
};

/**
 * Stores the member's own pick, and returns the choice that stands. Only a
 * pick is written here, never a start the server chose for them.
 */
export const writeChatLastRunOn = async ({
  tx,
  owner,
  update: { lastRunOn, origin },
  recordAuditEvent,
}: WriteChatLastRunOnOptions): Promise<ChatLastRunOn | null> => {
  const previous = await readChatLastRunOn(tx, owner);
  if (Bun.deepEquals(previous, lastRunOn)) {
    return previous;
  }
  const insert = tx
    .insert(chatRunOnUserChoices)
    .values({ ...owner, lastRunOn });
  const stored = await (
    origin === CHAT_LAST_RUN_ON_ORIGIN.browser
      ? insert.onConflictDoNothing()
      : insert.onConflictDoUpdate({
          target: [
            chatRunOnUserChoices.organizationId,
            chatRunOnUserChoices.userId,
          ],
          set: { lastRunOn, updatedAt: new Date() },
        })
  ).returning({ userId: chatRunOnUserChoices.userId });
  if (stored.length === 0) {
    return await readChatLastRunOn(tx, owner);
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: owner.userId,
    changes: { chatLastRunOn: { old: previous, new: lastRunOn } },
    metadata: { settings: "personal-chat-run-on" },
  });
  return lastRunOn;
};
