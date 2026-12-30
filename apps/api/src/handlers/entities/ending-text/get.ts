import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { entities } from "@/api/db/schema";
import { withContents } from "@/api/handlers/entities/deletion-tree";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readEndingText } from "@/api/lib/entities/ending-text";
import { LIMITS } from "@/api/lib/limits";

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
    "Whose saved, unpublished text deleting these items or this version would " +
    "end, for the question before it. The deletion checks again itself.",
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
  ]),
} satisfies WorkspaceHandlerConfig;

const readEndingTextEndpoint = createSafeHandler(
  config,
  async function* ({ safeDb, session, user, workspaceId, body }) {
    const endingText = yield* Result.await(
      safeDb(async (tx) => {
        const scope = {
          tx,
          organizationId: session.activeOrganizationId,
          workspaceId,
          userId: user.id,
        };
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
