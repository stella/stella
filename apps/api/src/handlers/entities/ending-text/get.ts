import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { entities } from "@/api/db/schema";
import deleteEntities from "@/api/handlers/entities/delete";
import { withContents } from "@/api/handlers/entities/deletion-tree";
import deleteVersion from "@/api/handlers/entities/versions/delete";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readEndingText } from "@/api/lib/entities/ending-text";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import { WORKSPACE_DELETION_PERMISSIONS } from "@/api/lib/workspace-deletion";

const config = {
  effect: "unverified",
  contract: "patch",
  access: "read",
  aggregateMutation: {
    type: "independent",
    reason: "Only reads; the deletion asks again under its own locks.",
  },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  description:
    "Whose saved, unpublished text deleting these items, this version or the " +
    "matter would end, for the question before it. The deletion checks again " +
    "itself.",
  permissions: { workspace: ["read"] },
  mcp: { type: "internal", reason: "document_processing" },
  body: v.variant("type", [
    v.strictObject({
      type: v.literal("items"),
      entityIds: v.pipe(
        v.array(resourceIdSchema("entity")),
        v.minLength(1),
        v.maxLength(LIMITS.entitiesPageSizeMax),
      ),
    }),
    v.strictObject({
      type: v.literal("version"),
      versionId: resourceIdSchema("entityVersion"),
    }),
    v.strictObject({ type: v.literal("matter") }),
  ]),
} satisfies WorkspaceHandlerConfig;

/** The question is for whoever may do what it asks about, by the same right. */
const DELETION_PERMISSIONS = {
  items: deleteEntities.config.permissions,
  version: deleteVersion.config.permissions,
  matter: WORKSPACE_DELETION_PERMISSIONS,
} as const;

const readEndingTextEndpoint = createSafeHandler(
  config,
  async function* ({ safeDb, session, user, workspaceId, body, memberRole }) {
    if (!hasMemberPermission(memberRole, DELETION_PERMISSIONS[body.type])) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "You do not have the right to delete this",
        }),
      );
    }
    const endingText = yield* Result.await(
      safeDb(async (tx) => {
        const scope = {
          tx,
          organizationId: session.activeOrganizationId,
          workspaceId,
          userId: user.id,
        };
        if (body.type === "matter") {
          return await readEndingText({ ...scope, ending: { type: "matter" } });
        }
        if (body.type === "version") {
          return await readEndingText({
            ...scope,
            ending: { type: "version", versionId: body.versionId },
          });
        }
        // SAFETY: the same items the deletion itself would take; one left out
        // by a cap would leave its text out of the question.
        const items = await tx
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.workspaceId, workspaceId),
              withContents(workspaceId, body.entityIds),
            ),
          );
        return await readEndingText({
          ...scope,
          ending: { type: "documents", entityIds: items.map(({ id }) => id) },
        });
      }),
    );
    return Result.ok({ endingText });
  },
);
export default readEndingTextEndpoint;
