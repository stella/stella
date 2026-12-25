import { Result } from "better-result";
import * as v from "valibot";

import { assertSharepointConnectionEnabled } from "@/api/handlers/sharepoint/enablement";
import { readDocumentWithLink } from "@/api/handlers/sharepoint/file-links";
import { documentLinkView } from "@/api/handlers/sharepoint/links/link-view";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const DOCUMENT_NOT_FOUND = "entity_not_found";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read the SharePoint link of a document imported with " +
    "sharepoint.imports.create: the file it came from, its mode (snapshot " +
    "or synced), who keeps a synced file up to date, and what the last " +
    "check found (in_sync, remote_ahead, remote_unavailable, access_lost, " +
    "pull_failed with its failureCode). lastCheck missed means the last " +
    "check could not read the file, so an in_sync document may be out of " +
    "date. Returns link: null for a document without a link.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "document_processing",
    readClass: "tenant",
    consumesServices: false,
  },
  access: "read",
  params: v.strictObject({
    workspaceId: resourceIdSchema("workspace"),
    entityId: resourceIdSchema("entity"),
  }),
} satisfies WorkspaceHandlerConfig;

const getSharepointLink = createSafeHandler(
  config,
  async function* ({ params: { entityId }, safeDb, session, workspaceId }) {
    yield* Result.await(
      assertSharepointConnectionEnabled({
        organizationId: session.activeOrganizationId,
        safeDb,
      }),
    );
    const document = yield* Result.await(
      safeDb(
        async (tx) => await readDocumentWithLink(tx, { workspaceId, entityId }),
      ),
    );
    if (document === undefined) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: DOCUMENT_NOT_FOUND,
          message: "Document not found in this matter",
          hint: "Check the document and matter IDs, then retry.",
        }),
      );
    }
    return Result.ok({
      link: document.link === null ? null : documentLinkView(document.link),
    });
  },
);

export default getSharepointLink;
