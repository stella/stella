import { Result } from "better-result";
import * as v from "valibot";

import {
  blankDocumentFields,
  createBlankDocument,
  oneStationeryChoice,
} from "@/api/handlers/entities/create-blank-document-service";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";

const bodySchema = v.pipe(
  v.object(blankDocumentFields),
  v.check(
    (value) => oneStationeryChoice(value),
    "Choose either stationery or applyLetterhead.",
  ),
);

export default createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    // Rendering and storing the file is too long for one transaction.
    idempotency: { type: "replay", commit: "handler" },
    contentDelivery: {
      type: "none",
      reason:
        "Stores document content and returns operation metadata rather than stored-file bytes.",
    },
    description:
      "Create a document in a matter whose file is a fresh DOCX built " +
      "from the stella template, optionally with a starter, stationery or parent folder. Returns " +
      "the entity, its file field, and the file name, so it can be opened in " +
      "the editor straight away. Use entities.create for a document with no " +
      "file at all.",
    body: bodySchema,
    permissions: { entity: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: entityFileRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "document_processing",
      consumesServices: true,
    },
  },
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
        style: { kind: "built_in_style" },
        requestReceipt,
      }),
    );

    return Result.ok(created);
  },
);
