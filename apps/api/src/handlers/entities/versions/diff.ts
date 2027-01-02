import * as v from "valibot";

import { loadEntityVersionComparison } from "@/api/handlers/entities/version-diff-sources";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { buildVersionChanges } from "@/api/lib/entity-versions/version-changes";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { buildLineDiffSegments } from "@/api/lib/text-diff";

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Returns a parsed version comparison rather than stored-file bytes.",
  },
  description:
    "Return a plain-text, line-level diff of one document version's DOCX " +
    "against its immediate predecessor; the first version is diffed against " +
    "an empty document. Both texts are resolved server-side from the ids, " +
    "and an empty segment list means nothing changed. Use " +
    "documents.compare for a DOCX redline between versions you " +
    "choose.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "read_document" },
  access: "read",
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    versionId: resourceIdSchema("entityVersion"),
  }),
  query: v.object({
    fieldId: resourceIdSchema("field"),
    previousVersionId: resourceIdSchema("entityVersion"),
  }),
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies WorkspaceHandlerConfig;

/**
 * Plain-text line diff of an entity version's DOCX against its
 * predecessor (the first version diffs against an empty document).
 * Content is resolved server-side from the version IDs after the
 * workspace check; an empty segment list means nothing changed.
 */
const versionDiff = createSafeHandler(
  config,
  async function* ({ request, safeDb, workspaceId, params, query, session }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const { compare, sources } = yield* loadEntityVersionComparison({
      safeDb,
      workspaceId,
      organizationId: session.activeOrganizationId,
      entityId: params.entityId,
      versionId: params.versionId,
      fieldId: query.fieldId,
      previousVersionId: query.previousVersionId,
      budget,
    });

    return compare((previous, next, options) => ({
      segments: buildLineDiffSegments(
        sources.prevText,
        sources.currentText,
        "excerpt",
        options.isOver,
      ),
      changes: buildVersionChanges(previous, next, options),
    }));
  },
);

export default versionDiff;
