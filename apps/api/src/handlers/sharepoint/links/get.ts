import { Result } from "better-result";
import * as v from "valibot";

import { assertSharepointConnectionEnabled } from "@/api/handlers/sharepoint/enablement";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  documentLinkView,
  notLinkedError,
} from "@/api/handlers/sharepoint/links/link-view";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read the SharePoint link of a document imported with " +
    "sharepoint.imports.create: the file it came from, its mode (snapshot " +
    "or synced), who keeps a synced file up to date, and what the last " +
    "check found (in_sync, remote_ahead, remote_unavailable, access_lost, " +
    "pull_failed with its failureCode).",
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
    const link = yield* Result.await(
      safeDb(
        async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
      ),
    );
    if (link === null) {
      return Result.err(notLinkedError());
    }
    return Result.ok({ link: documentLinkView(link) });
  },
);

export default getSharepointLink;
