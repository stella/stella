import { Result } from "better-result";
import { and, desc, eq, isNotNull, lt, or } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { LOOKUP_REGISTRIES } from "@stll/docx-engine/types";

import { allOf } from "@/api/db/predicates";
import {
  LOOKUP_FORMAT_PREFERENCE,
  templateLookupFormats,
  templateLookupFormatUserDefaults,
} from "@/api/db/schema";
import {
  FORMAT_LIMITS,
  toResponse,
} from "@/api/handlers/templates/lookup-formats/projection";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedTemplateLookupFormatId } from "@/api/lib/safe-id-boundaries";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List shared company specification formats and the default for a business registry in the active organization.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  query: v.object({
    registry: v.picklist(LOOKUP_REGISTRIES),
    limit: v.optional(
      numberFromString(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(FORMAT_LIMITS.pageMax),
        ),
      ),
    ),
    cursor: v.optional(paginationCursorSchema()),
  }),
} satisfies HandlerConfig;

const listLookupFormats = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, query }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? FORMAT_LIMITS.pageDefault,
    );
    const conditions = [
      eq(templateLookupFormats.organizationId, session.activeOrganizationId),
      eq(templateLookupFormats.registry, query.registry),
    ];
    if (query.cursor) {
      const parts = decodePaginationCursor(query.cursor);
      const id = parts?.at(0);
      if (
        parts?.length !== 2 ||
        !isUuidPaginationCursorPart(id) ||
        parts.at(1) !== query.registry
      ) {
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid cursor" }),
        );
      }
      conditions.push(
        lt(templateLookupFormats.id, brandPersistedTemplateLookupFormatId(id)),
      );
    }
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select()
          .from(templateLookupFormats)
          .where(allOf(conditions))
          // IDs are server-minted UUIDv7: immutable newest-first pagination.
          .orderBy(desc(templateLookupFormats.id))
          .limit(limit + 1),
      ),
    );
    const page = createCursorPage({
      rows,
      limit,
      cursorForItem: (row) => encodePaginationCursor([row.id, row.registry]),
    });
    // Both defaults in one statement: the organization's, which every colleague
    // sees, and the caller's own override of it. They are returned apart rather
    // than pre-resolved because the client labels the two rows differently; the
    // member who picked the organization's own default is one row answering to
    // both. Bounded at two: only one of each can exist.
    const defaultRows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select()
          .from(templateLookupFormats)
          .leftJoin(
            templateLookupFormatUserDefaults,
            and(
              eq(
                templateLookupFormatUserDefaults.formatId,
                templateLookupFormats.id,
              ),
              eq(templateLookupFormatUserDefaults.userId, user.id),
              eq(
                templateLookupFormatUserDefaults.organizationId,
                session.activeOrganizationId,
              ),
              eq(templateLookupFormatUserDefaults.registry, query.registry),
            ),
          )
          .where(
            and(
              eq(
                templateLookupFormats.organizationId,
                session.activeOrganizationId,
              ),
              eq(templateLookupFormats.registry, query.registry),
              or(
                isNotNull(templateLookupFormatUserDefaults.userId),
                eq(
                  templateLookupFormats.preference,
                  LOOKUP_FORMAT_PREFERENCE.DEFAULT,
                ),
              ),
            ),
          )
          .limit(2),
      ),
    );
    const defaultFormat = defaultRows.find(
      (row) =>
        row.template_lookup_formats.preference ===
        LOOKUP_FORMAT_PREFERENCE.DEFAULT,
    )?.template_lookup_formats;
    // The joined row is present exactly when the caller chose this format.
    const userDefaultFormat = defaultRows.find(
      (row) => row.template_lookup_format_user_defaults !== null,
    )?.template_lookup_formats;
    return Result.ok({
      ...page,
      items: page.items.map(toResponse),
      defaultFormat: defaultFormat ? toResponse(defaultFormat) : null,
      userDefaultFormat: userDefaultFormat
        ? toResponse(userDefaultFormat)
        : null,
    });
  },
);

export default listLookupFormats;
