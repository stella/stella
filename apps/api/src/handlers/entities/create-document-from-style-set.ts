import { Result } from "better-result";
import * as v from "valibot";

import {
  blankDocumentFields,
  createBlankDocument,
  oneStationeryChoice,
} from "@/api/handlers/entities/create-blank-document-service";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const bodySchema = v.pipe(
  v.object({
    ...blankDocumentFields,
    styleSetId: resourceIdSchema("styleSet"),
  }),
  v.check(
    (value) => oneStationeryChoice(value),
    "Choose either stationery or applyLetterhead.",
  ),
);

const config = {
  effect: "write",
  contract: "patch",
  // Rendering and storing the file is too long for one transaction.
  idempotency: { type: "replay", commit: "handler" },
  access: "write",
  contentDelivery: {
    type: "none",
    reason:
      "Creates a document from a style configuration without delivering stored-file bytes.",
  },
  permissions: { entity: ["create"], styleSet: ["use"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityFileRealtimeUpdates,
  mcp: { type: "internal", reason: "compound_consent" },
  body: bodySchema,
} satisfies WorkspaceHandlerConfig;

export default createSafeHandler(
  config,
  async function* ({
    scopedDb,
    safeDb,
    memberRole,
    session,
    user,
    workspaceId,
    body,
    recordAuditEvent,
    requestReceipt,
  }) {
    const created = yield* Result.await(
      createBlankDocument({
        scopedDb,
        organizationId: session.activeOrganizationId,
        workspaceId,
        userId: user.id,
        recordAuditEvent,
        safeDb,
        memberRole,
        starter: body.starter,
        stationery: body.stationery,
        applyLetterhead: body.applyLetterhead,
        name: body.name,
        parentId: body.parentId ?? null,
        style: { kind: "style_set", id: body.styleSetId },
        requestReceipt,
      }),
    );

    return Result.ok(created);
  },
);
