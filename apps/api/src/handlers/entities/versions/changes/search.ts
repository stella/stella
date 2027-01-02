import * as v from "valibot";

import { loadEntityVersionComparison } from "@/api/handlers/entities/version-diff-sources";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { searchVersionChanges } from "@/api/lib/entity-versions/version-changes";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";

const QUERY_MAX_LENGTH = 200;

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Returns a parsed version comparison rather than stored-file bytes.",
  },
  description:
    "Search all text a document version changed, old and new, and return the " +
    "sections and repeated replacements that hold the words.",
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
    query: v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1),
      v.maxLength(QUERY_MAX_LENGTH),
    ),
  }),
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies WorkspaceHandlerConfig;

const versionChangeSearch = createSafeHandler(
  config,
  async function* ({ request, safeDb, workspaceId, params, query, session }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const { compare } = yield* loadEntityVersionComparison({
      safeDb,
      workspaceId,
      organizationId: session.activeOrganizationId,
      entityId: params.entityId,
      versionId: params.versionId,
      fieldId: query.fieldId,
      previousVersionId: query.previousVersionId,
      budget,
    });

    return compare((previous, next, options) =>
      searchVersionChanges(previous, next, query.query, options),
    );
  },
);

export default versionChangeSearch;
