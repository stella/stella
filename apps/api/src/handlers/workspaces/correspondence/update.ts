import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { CORRESPONDENCE_HANDLING_STATES } from "@stll/api-contract/correspondence";

import { member } from "@/api/db/auth-schema";
import { correspondence, workspaceMembers } from "@/api/db/schema";
import { correspondenceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readOrganizationDataBoxIds } from "@/api/lib/email/correspondence/data-box/organization-boxes";
import {
  readCorrespondenceChannel,
  readCorrespondenceProvenance,
} from "@/api/lib/email/correspondence/provenance";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const HANDLING_STATE_SCHEMA_VALUES = [
  "new",
  "handled",
] as const satisfies typeof CORRESPONDENCE_HANDLING_STATES;

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Update supplied handling fields of a matter correspondence record. Omitted fields stay unchanged; null assignee clears assignment.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: correspondenceRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "correspondence",
    consumesServices: false,
  },
  params: workspaceParams({
    correspondenceId: resourceIdSchema("correspondence"),
  }),
  body: v.object({
    handlingState: v.optional(
      v.union([
        v.literal(HANDLING_STATE_SCHEMA_VALUES[0]),
        v.literal(HANDLING_STATE_SCHEMA_VALUES[1]),
      ]),
    ),
    assigneeId: v.optional(v.nullable(resourceIdSchema("user"))),
  }),
} satisfies WorkspaceHandlerConfig;

const updateCorrespondence = createSafeHandler(
  config,
  async function* ({
    body,
    params: { correspondenceId },
    safeDb,
    workspaceId,
    session,
    recordAuditEvent,
  }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        if (body.assigneeId !== undefined && body.assigneeId !== null) {
          const [organizationMember] = await tx
            .select({ id: member.id })
            .from(member)
            .where(
              and(
                eq(member.organizationId, session.activeOrganizationId),
                eq(member.userId, body.assigneeId),
              ),
            )
            .limit(1)
            .for("update");
          if (organizationMember === undefined) {
            return { type: "invalid_assignee" as const };
          }
          const [assignee] = await tx
            .select({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                eq(workspaceMembers.userId, body.assigneeId),
              ),
            )
            .limit(1)
            .for("update");
          if (assignee === undefined) {
            return { type: "invalid_assignee" as const };
          }
        }
        const [existing] = await tx
          .select({
            handlingState: correspondence.handlingState,
            assigneeId: correspondence.assigneeId,
          })
          .from(correspondence)
          .where(
            and(
              eq(correspondence.workspaceId, workspaceId),
              eq(correspondence.id, correspondenceId),
            ),
          )
          .for("update")
          .limit(1);
        if (existing === undefined) {
          return { type: "not_found" as const };
        }
        const [record] = await tx
          .update(correspondence)
          .set({
            handlingState: body.handlingState,
            assigneeId: body.assigneeId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(correspondence.workspaceId, workspaceId),
              eq(correspondence.id, correspondenceId),
            ),
          )
          .returning();
        if (record === undefined) {
          return { type: "not_found" as const };
        }
        if (
          existing.handlingState !== record.handlingState ||
          existing.assigneeId !== record.assigneeId
        ) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
            resourceId: correspondenceId,
            metadata: { subject: record.subject },
            changes: {
              ...(existing.handlingState === record.handlingState
                ? {}
                : {
                    handlingState: {
                      old: existing.handlingState,
                      new: record.handlingState,
                    },
                  }),
              ...(existing.assigneeId === record.assigneeId
                ? {}
                : {
                    assigneeId: {
                      old: existing.assigneeId,
                      new: record.assigneeId,
                    },
                  }),
            },
          });
        }
        const organizationBoxIds =
          record.channel === "data_box"
            ? await readOrganizationDataBoxIds(tx, session.activeOrganizationId)
            : [];
        const channel = readCorrespondenceChannel(record, organizationBoxIds);
        const {
          source,
          sourceEntityId,
          intake,
          originalSignature,
          authenticatedSenderAddress,
          spf,
          dkim,
          dmarc,
          alignedIdentifier,
          organizationId: _organizationId,
          workspaceId: _workspaceId,
          contentHash: _contentHash,
          dedupKey: _dedupKey,
          ...publicRecord
        } = record;
        return {
          type: "ok" as const,
          record: {
            ...publicRecord,
            ...channel,
            ...readCorrespondenceProvenance({
              source,
              sourceEntityId,
              intake,
              originalSignature,
              authenticatedSenderAddress,
              spf,
              dkim,
              dmarc,
              alignedIdentifier,
            }),
          },
        };
      }),
    );
    switch (result.type) {
      case "ok":
        return Result.ok({ record: result.record });
      case "not_found":
        return Result.err(
          new HandlerError({
            status: 404,
            message: "Correspondence not found",
          }),
        );
      case "invalid_assignee":
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Assignee must belong to the matter",
          }),
        );
      default: {
        result satisfies never;
        return panic("Unhandled correspondence update result");
      }
    }
  },
);

export default updateCorrespondence;
