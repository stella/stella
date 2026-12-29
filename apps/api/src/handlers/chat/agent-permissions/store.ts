import { panic } from "better-result";
import { and, count, eq } from "drizzle-orm";

import {
  CHAT_AGENT_PERMISSIONS_MAX,
  type ChatAgentPermissionSubject,
  storedAgentPermissionSubject,
} from "@stll/api-contract/chat-agent-permission-subject";
import type { ChatLocalRunHarness } from "@stll/api-contract/chat-run-target";

import { chatAgentPermissions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ownedAgentPermissions } from "@/api/handlers/chat/agent-permissions/load";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

type StoreAgentPermissionOptions = {
  owner: { organizationId: SafeId<"organization">; userId: SafeId<"user"> };
  harness: ChatLocalRunHarness;
  subject: ChatAgentPermissionSubject;
  recordAuditEvent: AuditRecorder;
  /** The most one member keeps in the organization. */
  max?: number;
};

/** Store one standing permission; an equal one that is stored is the answer. */
export const storeAgentPermissionOnTx = async (
  tx: Transaction,
  {
    owner,
    harness,
    subject,
    recordAuditEvent,
    max = CHAT_AGENT_PERMISSIONS_MAX,
  }: StoreAgentPermissionOptions,
): Promise<
  | { type: "stored"; id: SafeId<"chatAgentPermission"> }
  | { type: "limit-reached" }
> => {
  // The same per-user collection lock as tool grants: one writer at a time
  // keeps the cap exact.
  await withAggregateLock({ tx, aggregate: "chatToolGrants", id: owner });
  const stored = storedAgentPermissionSubject(subject);
  const existing = (
    await tx
      .select({ id: chatAgentPermissions.id })
      .from(chatAgentPermissions)
      .where(
        and(
          ownedAgentPermissions(owner),
          eq(chatAgentPermissions.harness, harness),
          eq(chatAgentPermissions.subjectType, stored.subjectType),
          eq(chatAgentPermissions.subjectKey, stored.subjectKey),
        ),
      )
      .limit(1)
  ).at(0);
  if (existing) {
    return { type: "stored", id: existing.id };
  }
  const held =
    (
      await tx
        .select({ held: count() })
        .from(chatAgentPermissions)
        .where(ownedAgentPermissions(owner))
    ).at(0)?.held ?? 0;
  if (held >= max) {
    return { type: "limit-reached" };
  }
  const { id } =
    (
      await tx
        .insert(chatAgentPermissions)
        .values({ ...owner, harness, ...stored })
        .returning({ id: chatAgentPermissions.id })
    ).at(0) ?? panic("An agent permission insert returned no row");
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_AGENT_PERMISSION,
    resourceId: id,
    workspaceId: null,
    metadata: { harness, subject, scope: "always" },
  });
  return { type: "stored", id };
};
