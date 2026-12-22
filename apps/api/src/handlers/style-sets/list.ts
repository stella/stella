import { Result } from "better-result";
import { desc, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { allOf } from "@/api/db/predicates";
import { BUILT_IN_STYLE_USAGE_ITEM_ID, styleSets } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  LIBRARY_EDITOR_COLUMNS,
  libraryEditorJoins,
  toLibraryEditor,
} from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedStyleSetId } from "@/api/lib/safe-id-boundaries";
import { styleSetColumns } from "@/api/lib/style-sets";
import { readLibraryUsage } from "@/api/lib/templates/library-usage/read";

const querySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.styleSetsPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the organization's style sets, most recently updated first, with " +
    "cursor pagination; deleted ones are left out. Each item carries the " +
    "name, file name, size in bytes, timestamps, and the member who last " +
    "changed it (null when unknown), and the response also " +
    "reports the maximum number of style sets the organization may hold.",
  permissions: { styleSet: ["use"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  query: querySchema,
} satisfies HandlerConfig;

const styleSetCursor = createTimestampIdCursorCodec({
  column: styleSets.updatedAt,
  brandId: brandPersistedStyleSetId,
});

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.styleSetsPageSizeDefault,
    );
    const conditions = [
      eq(styleSets.organizationId, session.activeOrganizationId),
      isNull(styleSets.deletedAt),
    ];

    if (query.cursor) {
      const cursor = styleSetCursor.decode(query.cursor);
      if (!cursor) {
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid cursor" }),
        );
      }
      const cursorCondition = styleSetCursor.keysetAfter({
        cursor,
        idColumn: styleSets.id,
        direction: "descending",
      });
      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const { rows, usageOf } = yield* Result.await(
      safeDb(async (tx) => {
        const {
          member: [editorMember, editorMemberCondition],
          user: [editorUser, editorUserCondition],
        } = libraryEditorJoins(
          styleSets.updatedBy,
          session.activeOrganizationId,
        );
        const pageRows = await tx
          .select({
            ...styleSetColumns,
            ...LIBRARY_EDITOR_COLUMNS,
            updatedAtCursor: styleSetCursor.cursorValue.as("updated_at_cursor"),
          })
          .from(styleSets)
          .leftJoin(editorMember, editorMemberCondition)
          .leftJoin(editorUser, editorUserCondition)
          .where(allOf(conditions))
          .orderBy(desc(styleSets.updatedAt), desc(styleSets.id))
          .limit(limit + 1);
        return {
          rows: pageRows,
          // The built-in stella style has no row; its uses are counted under
          // an id of its own, read beside the saved sets'.
          usageOf: await readLibraryUsage(tx, {
            organizationId: session.activeOrganizationId,
            kind: "style_set",
            itemIds: [
              BUILT_IN_STYLE_USAGE_ITEM_ID,
              ...pageRows.map((row) => row.id),
            ],
          }),
        };
      }),
    );
    const page = createCursorPage({
      rows,
      limit,
      cursorForItem: (item) =>
        styleSetCursor.encode(item.updatedAtCursor, item.id),
    });

    return Result.ok({
      ...page,
      items: page.items.map((item) => ({
        id: item.id,
        name: item.name,
        fileName: item.fileName,
        sizeBytes: item.sizeBytes,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        usage: usageOf(item.id),
        updatedBy: toLibraryEditor(item),
      })),
      builtInStyleUsage: usageOf(BUILT_IN_STYLE_USAGE_ITEM_ID),
      styleSetsCountLimit: LIMITS.styleSetsCount,
    });
  },
);
