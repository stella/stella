import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readDocumentTypes } from "@/api/lib/document-types/read-types";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the organization's document types in display order, each with its " +
    "id, immutable key, label, former names (documents may still carry one), " +
    "and sort order. The starter taxonomy is seeded when the organization is " +
    "created, so this only ever reads. The list is bounded and returned " +
    "whole rather than paginated.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workspace_schema",
    consumesServices: false,
  },
  access: "read",
} satisfies HandlerConfig;

// Pure read. The starter taxonomy is seeded when an organization is created
// (`afterCreateOrganization` in `lib/auth.ts`) and backfilled for pre-existing
// orgs by migration, so listing never writes. This keeps the handler's `read`
// access truthful: a read-only credential cannot mint document types by
// listing them.
const listDocumentTypes = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const organizationId = session.activeOrganizationId;

    // Bounded org taxonomy; a plain ordered array is returned rather than a
    // paginated `Page<T>` envelope.
    const items = yield* Result.await(
      safeDb(async (tx) => await readDocumentTypes(tx, organizationId)),
    );

    return Result.ok({ items });
  },
);

export default listDocumentTypes;
