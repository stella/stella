import { Result } from "better-result";
import * as v from "valibot";

import {
  conflictView,
  readConflictFiles,
  readOpenConflicts,
  SHAREPOINT_CONFLICT_PAGE_SIZE,
  sharepointConflictCursor,
} from "@/api/handlers/sharepoint/conflicts/conflict-view";
import { assertSharepointConnectionEnabled } from "@/api/handlers/sharepoint/enablement";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the open sync conflicts of a document kept up to date with a " +
    "SharePoint file: versions SharePoint did not take because its file " +
    "changed first (remote_changed) or was locked (remote_locked). Each " +
    "names the refused version (localVersionId) and, once the document took " +
    "SharePoint's file, that version (remoteVersionId) and its file property " +
    "(filePropertyId, which documents.compare takes), with the decisions " +
    "sharepoint.conflicts.resolve takes on it now. Both versions stay in " +
    `the document's history. Newest first, ${String(SHAREPOINT_CONFLICT_PAGE_SIZE)} ` +
    "a page; pass nextCursor as cursor for older ones.",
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
  query: v.strictObject({
    cursor: v.optional(paginationCursorSchema()),
  }),
} satisfies WorkspaceHandlerConfig;

const listSharepointConflicts = createSafeHandler(
  config,
  async function* ({
    params: { entityId },
    query: { cursor },
    safeDb,
    session,
    workspaceId,
  }) {
    yield* Result.await(
      assertSharepointConnectionEnabled({
        organizationId: session.activeOrganizationId,
        safeDb,
      }),
    );
    const after =
      cursor === undefined
        ? undefined
        : sharepointConflictCursor.decode(cursor);
    if (after === null) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message: "Invalid cursor",
          hint: "List the conflicts again without a cursor to start from the newest.",
        }),
      );
    }
    const listed = yield* Result.await(
      safeDb(async (tx) => {
        const scope = { workspaceId, entityId };
        const page = await readOpenConflicts(tx, { ...scope, after });
        const files = await readConflictFiles(tx, scope, page.conflicts);
        return {
          conflicts: page.conflicts.map((conflict) =>
            conflictView(conflict, files),
          ),
          nextCursor: page.nextCursor,
        };
      }),
    );
    return Result.ok(listed);
  },
);

export default listSharepointConflicts;
