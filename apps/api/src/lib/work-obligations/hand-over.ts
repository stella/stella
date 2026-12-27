import { and, eq } from "drizzle-orm";

import {
  WORK_OBLIGATION_EVENT_TYPE,
  WORK_OBLIGATION_STATUS,
  workObligationEvents,
  workObligations,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import type { lockWorkObligation } from "@/api/lib/work-obligations/lock-work-obligation";

type HandOverOptions = {
  tx: Transaction;
  /** Locked by the caller, open, and not the next owner's already. */
  existing: NonNullable<Awaited<ReturnType<typeof lockWorkObligation>>>;
  actorUserId: SafeId<"user">;
  nextOwnerUserId: SafeId<"user">;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/** Makes another person answer for the work; they have to confirm it. */
export const handOverWorkObligation = async ({
  tx,
  existing,
  actorUserId,
  nextOwnerUserId,
  now,
  recordAuditEvent,
}: HandOverOptions): Promise<void> => {
  const { entityId, workspaceId, ownerUserId: previousOwnerUserId } = existing;
  const set = {
    ownerUserId: nextOwnerUserId,
    acknowledgedAt: null,
    acknowledgedByUserId: null,
    updatedAt: now,
  };
  const moves =
    existing.status !== WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT;
  const recordHandOver = async (auditTx: Transaction) => {
    if (!moves) {
      await auditTx
        .update(workObligations)
        .set(set)
        .where(
          and(
            eq(workObligations.entityId, entityId),
            eq(workObligations.workspaceId, workspaceId),
          ),
        );
    }
    await auditTx.insert(workObligationEvents).values({
      id: createSafeId<"workObligationEvent">(),
      workspaceId,
      obligationEntityId: entityId,
      actorUserId,
      type:
        previousOwnerUserId === null
          ? WORK_OBLIGATION_EVENT_TYPE.OWNER_ASSIGNED
          : WORK_OBLIGATION_EVENT_TYPE.DELEGATED,
      details: {
        type: "ownership_changed",
        previousOwnerUserId,
        nextOwnerUserId,
      },
      occurredAt: now,
    });
    await recordAuditEvent(auditTx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
      resourceId: entityId,
      workspaceId,
      changes: {
        ownerUserId: { old: previousOwnerUserId, new: nextOwnerUserId },
      },
    });
  };
  if (!moves) {
    await recordHandOver(tx);
    return;
  }
  await transitionBatch({
    tx,
    spec: TRANSITIONS.workObligations,
    ids: [entityId],
    options: {
      from: [existing.status],
      to: WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
      guard: eq(workObligations.workspaceId, workspaceId),
      set,
    },
    recordTransitionAuditEvent: recordHandOver,
  });
};
