import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { listLibraryWorks as readLibraryWorks } from "@/api/lib/library/library-reads";
import { decodeLibraryWorkCursor } from "@/api/lib/library/library-work-page";

import { listLibraryWorksQuerySchema } from "./schemas";

const DEFAULT_PAGE_SIZE = 50;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the organization's internal library works (commentaries, monographs, " +
    "textbooks, and manuals) with their editions and latest processing status, " +
    "a page at a time.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  query: listLibraryWorksQuerySchema,
} satisfies HandlerConfig;

const listLibraryWorks = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const {
      cursor,
      limit = DEFAULT_PAGE_SIZE,
      sort = "updated",
      query: search,
      ...filters
    } = query;
    const after =
      cursor === undefined ? undefined : decodeLibraryWorkCursor(cursor, sort);
    if (after === null) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          issues: [
            { path: "cursor", message: "Not from the book list in this order" },
          ],
          message:
            "This cursor is not from the book list in this order. Omit it to start again.",
        }),
      );
    }

    return Result.ok(
      yield* Result.await(
        readLibraryWorks({
          after,
          filters: { ...filters, search },
          limit,
          organizationId: session.activeOrganizationId,
          safeDb,
          sort,
        }),
      ),
    );
  },
);

export default listLibraryWorks;
