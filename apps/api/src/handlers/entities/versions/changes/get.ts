import { Result } from "better-result";
import * as v from "valibot";

import { VERSION_CHANGE_SECTION_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import { numberFromString } from "@stll/api-contract/http-input";

import { loadEntityVersionDiffSources } from "@/api/handlers/entities/version-diff-sources";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { readVersionChangeSection } from "@/api/lib/version-changes";

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Returns a parsed version comparison rather than stored-file bytes.",
  },
  description:
    "Return the changed paragraphs of one section of a document version, by " +
    "the section's index in the version's change overview.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "read_document" },
  access: "read",
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    versionId: resourceIdSchema("entityVersion"),
    section: numberFromString(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies WorkspaceHandlerConfig;

const versionChangeSection = createSafeHandler(
  config,
  async function* ({ request, safeDb, workspaceId, params, session }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const sources = yield* loadEntityVersionDiffSources({
      safeDb,
      workspaceId,
      organizationId: session.activeOrganizationId,
      entityId: params.entityId,
      versionId: params.versionId,
      budget,
    });

    const section = readVersionChangeSection(
      sources.prevParagraphs,
      sources.currentParagraphs,
      params.section,
    );
    return section === null
      ? Result.err(
          new HandlerError({
            status: 404,
            code: VERSION_CHANGE_SECTION_NOT_FOUND_ERROR_CODE,
            message: "Section not found",
          }),
        )
      : Result.ok(section);
  },
);

export default versionChangeSection;
