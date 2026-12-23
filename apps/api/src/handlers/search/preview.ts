import { Result } from "better-result";
import * as v from "valibot";

import { SEARCH_PREVIEW_EXCERPT_MAX_LENGTH } from "@stll/api-contract/limits";
import { classifyFailure } from "@stll/errors";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { searchProvenanceError } from "@/api/handlers/search/provenance-error";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ArtefactProvenanceDecodeError } from "@/api/lib/chat/artefact-provenance";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { readSearchPreview } from "@/api/lib/search/preview";
import { GLOBAL_SEARCH_RESULT_TYPES } from "@/api/lib/search/types";

export const searchPreviewBodySchema = v.object({
  query: v.pipe(v.string(), v.maxLength(LIMITS.searchQueryMaxLength)),
  resultId: v.pipe(v.string(), v.uuid()),
  /** The hit's own excerpt: a decision's preview looks there first. */
  excerpt: v.optional(
    v.pipe(v.string(), v.maxLength(SEARCH_PREVIEW_EXCERPT_MAX_LENGTH)),
  ),
  type: v.picklist(GLOBAL_SEARCH_RESULT_TYPES),
});

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "search_ui" },
  access: "read",
  body: searchPreviewBodySchema,
} satisfies HandlerConfig;

type SearchPreviewHandlerOptions = {
  query: Parameters<typeof readSearchPreview>[0];
  scopedDb: ScopedDb;
  readPreview?: typeof readSearchPreview;
};

export const searchPreviewHandler = async ({
  query,
  scopedDb,
  readPreview = readSearchPreview,
}: SearchPreviewHandlerOptions) => {
  const preview = await readPreview(query, scopedDb);
  if (preview.isErr()) {
    if (ArtefactProvenanceDecodeError.is(preview.error)) {
      return Result.err(searchProvenanceError(preview.error));
    }
    return Result.err(
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Search results could not be read",
          cause: preview.error,
        }),
        "tagged_failure",
      ),
    );
  }
  if (preview.value === null) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Search result not found",
      }),
    );
  }
  return Result.ok(preview.value);
};

const searchPreviewEndpoint = createSafeRootHandler(
  config,
  async function* ({ body, getActiveWorkspaceIds, scopedDb, session, user }) {
    const activeWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    return yield* Result.await(
      Result.tryPromise(
        async () =>
          await searchPreviewHandler({
            query: {
              query: body.query,
              resultId: body.resultId,
              excerpt: body.excerpt,
              type: body.type,
              organizationId: session.activeOrganizationId,
              userId: user.id,
              accessibleWorkspaceIds: activeWorkspaceIds,
            },
            scopedDb,
          }),
      ),
    );
  },
);

export default searchPreviewEndpoint;
