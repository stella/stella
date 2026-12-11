import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { sharepointFileLinks } from "@/api/db/schema";
import { assertSharepointConnectionEnabled } from "@/api/handlers/sharepoint/enablement";
import { linkRemovedAuditEvent } from "@/api/handlers/sharepoint/file-links";
import { notLinkedError } from "@/api/handlers/sharepoint/links/link-view";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Unlink a document from its SharePoint file. The document and its " +
    "versions stay; it is no longer kept up to date. Importing the file " +
    "again links it to the same document.",
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: noResourceSetUpdates(
    "A link is read with its document; no list an open tab shows changes.",
  ),
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: false,
  },
  params: v.strictObject({
    workspaceId: resourceIdSchema("workspace"),
    entityId: resourceIdSchema("entity"),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Deletes one link row by its document key and records its audit event in the same transaction.",
  },
} satisfies WorkspaceHandlerConfig;

const deleteSharepointLink = createSafeHandler(
  config,
  async function* ({
    params: { entityId },
    recordAuditEvent,
    safeDb,
    session,
    workspaceId,
  }) {
    yield* Result.await(
      assertSharepointConnectionEnabled({
        organizationId: session.activeOrganizationId,
        safeDb,
      }),
    );
    const removed = yield* Result.await(
      safeDb(async (tx) => {
        const deleted = await tx
          .delete(sharepointFileLinks)
          .where(
            and(
              eq(sharepointFileLinks.workspaceId, workspaceId),
              eq(sharepointFileLinks.entityId, entityId),
            ),
          )
          .returning({ id: sharepointFileLinks.id });
        const link = deleted.at(0);
        if (link === undefined) {
          return false;
        }
        await recordAuditEvent(
          tx,
          linkRemovedAuditEvent({ workspaceId, entityId, linkId: link.id }),
        );
        return true;
      }),
    );
    if (!removed) {
      return Result.err(notLinkedError());
    }
    return Result.ok({ entityId });
  },
);

export default deleteSharepointLink;
