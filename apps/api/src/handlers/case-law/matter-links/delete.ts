import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawMatterLinks } from "@/api/db/schema";
import { status } from "@/api/http/status";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";

type DeleteMatterLinkProps = {
  scopedDb: ScopedDb;
  workspaceId: SafeId<"workspace">;
  linkId: SafeId<"caseLawMatterLink">;
  recordAuditEvent: AuditRecorder;
};

export const deleteMatterLinkHandler = async ({
  scopedDb,
  workspaceId,
  linkId,
  recordAuditEvent,
}: DeleteMatterLinkProps) => {
  const deleted = await scopedDb(async (tx) => {
    const rows = await tx
      .delete(caseLawMatterLinks)
      .where(
        and(
          eq(caseLawMatterLinks.id, linkId),
          eq(caseLawMatterLinks.workspaceId, workspaceId),
        ),
      )
      .returning({
        id: caseLawMatterLinks.id,
        decisionId: caseLawMatterLinks.decisionId,
      });

    const removed = rows.at(0);
    if (removed !== undefined) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
        resourceId: linkId,
        workspaceId,
        metadata: { decisionId: removed.decisionId },
      });
    }

    return rows;
  });

  if (deleted.length === 0) {
    return status(404, { message: "Matter link not found" });
  }

  return { success: true };
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Unlink one case-law decision from a matter, deleting the link and the " +
    "note recorded on it. The decision itself stays in the case-law corpus and " +
    "can be linked again.",
  permissions: { entity: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "legal_corpus_admin",
    consumesServices: false,
  },
  params: workspaceParams({
    linkId: resourceIdSchema("caseLawMatterLink"),
  }),
} satisfies WorkspaceHandlerConfig;

const deleteMatterLink = createSafeHandler(
  config,
  async function* ({
    params: { linkId },
    recordAuditEvent,
    scopedDb,
    workspaceId,
  }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await deleteMatterLinkHandler({
            workspaceId,
            linkId,
            scopedDb,
            recordAuditEvent,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export default deleteMatterLink;
