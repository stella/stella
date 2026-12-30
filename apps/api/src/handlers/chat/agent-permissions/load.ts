import { panic } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import {
  agentPermissionSubjectOf,
  CHAT_AGENT_PERMISSIONS_MAX,
} from "@stll/api-contract/chat-agent-permission-subject";

import { chatAgentPermissions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";

type AgentPermissionOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** The member's own rows in the organization. */
export const ownedAgentPermissions = ({
  organizationId,
  userId,
}: AgentPermissionOwner) =>
  and(
    eq(chatAgentPermissions.organizationId, organizationId),
    eq(chatAgentPermissions.userId, userId),
  );

/** The member's standing permissions in the organization, by agent. */
export const readAgentPermissionsOnTx = async (
  tx: Transaction,
  owner: AgentPermissionOwner,
) => {
  const read = await readBounded(
    tx
      .select({
        id: chatAgentPermissions.id,
        harness: chatAgentPermissions.harness,
        subjectType: chatAgentPermissions.subjectType,
        subjectKey: chatAgentPermissions.subjectKey,
      })
      .from(chatAgentPermissions)
      .where(ownedAgentPermissions(owner))
      .orderBy(
        asc(chatAgentPermissions.harness),
        asc(chatAgentPermissions.subjectType),
        asc(chatAgentPermissions.subjectKey),
      ),
    CHAT_AGENT_PERMISSIONS_MAX,
  );
  // Creation refuses past the cap under the grant collection lock.
  if (read.type === "overflow") {
    return panic("Stored agent permissions exceed their per-user cap");
  }
  return read.rows.map(({ id, harness, ...stored }) => ({
    id,
    harness,
    subject: agentPermissionSubjectOf(stored),
  }));
};
