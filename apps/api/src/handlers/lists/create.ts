import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { LIST_PURPOSES } from "@stll/api-contract/list-purposes";

import { legalLists, workspaces } from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { displayNameSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import { requestMatterDescriptionsAsOwner } from "@/api/lib/search/process-extraction";

const bodySchema = v.object({
  name: displayNameSchema(),
  description: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(10_000)))),
  purpose: v.optional(v.picklist(LIST_PURPOSES)),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Create a list in a matter from a name, an optional description and " +
    "what it is for; it starts active and empty. Set `purpose` to " +
    "`timeline` (events by date), `facts`, `questions` (what is still to be " +
    "found out), `requirements` (what has to be met) or `open` (none of " +
    "these); without it the list has no recorded purpose. Refused once the matter holds its maximum " +
    "number of lists. Add structure afterwards with lists.sections.create " +
    "and lists.columns.create.",
  permissions: { view: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: legalListRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: bodySchema,
} satisfies WorkspaceHandlerConfig;

const createList = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, user, body, recordAuditEvent }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .for("update");
        const count = await tx.$count(
          legalLists,
          eq(legalLists.workspaceId, workspaceId),
        );
        if (count >= LIMITS.legalListsPerWorkspace) {
          return { status: "limit" as const };
        }

        const id = createSafeId<"legalList">();
        const created = await tx
          .insert(legalLists)
          .values({
            id,
            workspaceId,
            name: body.name,
            description: body.description ?? null,
            purpose: body.purpose ?? null,
            createdBy: user.id,
          })
          .returning({ id: legalLists.id });

        if (!created.at(0)) {
          panic("Failed to create legal List");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST,
          resourceId: id,
          changes: {
            created: {
              old: null,
              new: {
                name: body.name,
                description: body.description ?? null,
                purpose: body.purpose ?? null,
                status: "active",
              },
            },
          },
        });

        return { status: "created" as const, id };
      }),
    );

    if (result.status === "limit") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Lists limit reached for this workspace",
        }),
      );
    }

    // The matter may have just become active for document understanding:
    // its files are described ahead of a request, after this commit.
    // loss-ok: the document worker's description census asks for the same
    // descriptions later
    detached(async () => {
      await requestMatterDescriptionsAsOwner(workspaceId);
    }, "lists.request-descriptions");

    return Result.ok({ id: result.id });
  },
);

export default createList;
