import { Result } from "better-result";
import * as v from "valibot";

import { readMatterReaders } from "@/api/handlers/sharepoint/access-warning";
import { assertSharepointConnectionEnabled } from "@/api/handlers/sharepoint/enablement";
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
    "List who besides the caller can open a matter, and so read every " +
    "file imported into it from SharePoint, whatever SharePoint allows " +
    "them: each person's user id, name, email and image, ordered by name, " +
    "with the matter's visibility and the organization's access policy " +
    "(warn: sharepoint.imports.create, and sharepoint.links.update to " +
    "synced, need confirmAccessWarning while this list is not empty).",
  // Those who can bring files into the matter see who will read them.
  permissions: { workspace: ["read"], entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "document_processing",
    readClass: "tenant",
    consumesServices: false,
  },
  access: "read",
  params: v.strictObject({ workspaceId: resourceIdSchema("workspace") }),
} satisfies WorkspaceHandlerConfig;

/**
 * `GET /v1/sharepoint/readers/:workspaceId`: everyone besides the caller who
 * can open the matter, for the confirmation an import or a synced link asks
 * for.
 */
const listSharepointMatterReaders = createSafeHandler(
  config,
  async function* ({ safeDb, session, user, workspaceId }) {
    const organizationId = session.activeOrganizationId;
    yield* Result.await(
      assertSharepointConnectionEnabled({ organizationId, safeDb }),
    );
    const readers = yield* Result.await(
      safeDb(
        async (tx) =>
          await readMatterReaders(tx, {
            organizationId,
            workspaceId,
            callerId: user.id,
          }),
      ),
    );
    return Result.ok(readers);
  },
);

export default listSharepointMatterReaders;
