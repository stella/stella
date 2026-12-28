import { panic, Result } from "better-result";

import {
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_NOT_FOUND_CODE,
  LIBRARY_EDITION_WITHOUT_TEXT_CODE,
} from "@stll/api-contract/library";

import {
  libraryEditionParamsSchema,
  searchLibraryEditionQuerySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { searchLibraryEditionSections } from "@/api/lib/library/library-reads";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Server-side full-text search across all section shards of an edition's active revision.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  params: libraryEditionParamsSchema,
  query: searchLibraryEditionQuerySchema,
} satisfies HandlerConfig;

const searchLibraryEdition = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, query }) {
    const result = yield* Result.await(
      safeDb(
        async (tx) =>
          await searchLibraryEditionSections(tx, {
            editionId: params.editionId,
            organizationId: session.activeOrganizationId,
            query: query.query,
          }),
      ),
    );

    switch (result.type) {
      case "not_found":
        return Result.err(
          new HandlerError({
            status: 404,
            code: LIBRARY_EDITION_NOT_FOUND_CODE,
            message: "Library edition not found",
          }),
        );
      case "being_read":
        return Result.err(
          new HandlerError({
            status: 409,
            code: LIBRARY_EDITION_BEING_READ_CODE,
            message:
              "This edition is being read, so its text cannot be searched yet. Try again when it is done.",
          }),
        );
      case "without_text":
        return Result.err(
          new HandlerError({
            status: 409,
            code: LIBRARY_EDITION_WITHOUT_TEXT_CODE,
            message:
              "This edition has no text to search, and it is not being read. Read its files again, or import the book again.",
          }),
        );
      case "searched":
        return Result.ok({
          items: result.items.map(
            ({ sectionId, sectionIndex, slug, title, snippet, rank }) => ({
              sectionId,
              sectionIndex,
              slug,
              title,
              snippet,
              rank,
            }),
          ),
          truncated: result.truncated,
        });
      default:
        result satisfies never;
        return panic("Unhandled library search result");
    }
  },
);

export default searchLibraryEdition;
