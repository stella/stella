import { Result } from "better-result";
import { and, eq, gt, sql } from "drizzle-orm";
import * as v from "valibot";

import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";

import {
  organizationGroupMembers as roster,
  organizationGroups as groups,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

type GroupRow = typeof groups.$inferSelect;
type InternalGroupColumn =
  | "organizationId" // Scoped by the session.
  | "nameKey" // Used only for ordering and pagination.
  | "createdBy" // Audit metadata stays internal.
  | "createdAt"
  | "updatedAt";

const projectGroup = ({
  id,
  name,
  description,
  userIds,
}: Pick<GroupRow, "id" | "name" | "description"> & { userIds: string[] }) => ({
  id,
  name,
  description,
  userIds,
});

type GroupFields = Omit<ReturnType<typeof projectGroup>, "userIds">;
true satisfies UnprojectedColumns<
  GroupRow,
  GroupFields,
  InternalGroupColumn
> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<
  GroupRow,
  GroupFields,
  InternalGroupColumn
> extends never
  ? true
  : never;

const listGroups = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    access: "read",
    description:
      "List the active organization's knowhow groups by name, a page at a time, including each group ID and its members' user IDs.",
    permissions: { organizationGroup: ["read"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "organization_admin",
      consumesServices: false,
    },
    query: v.strictObject({
      cursor: v.optional(paginationCursorSchema({ maxChars: 1024 })),
    }),
  },
  async function* ({ safeDb, session, query }) {
    const limit = normalizeTenantPageLimit(200);
    const parts = query.cursor ? decodePaginationCursor(query.cursor) : null;
    const after = parts?.at(0);
    if (
      query.cursor &&
      (parts?.length !== 1 ||
        typeof after !== "string" ||
        !after ||
        after.includes("\0"))
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: ORGANIZATION_GROUP_ERROR.invalidCursor,
          message: "Invalid group cursor. Restart the list without a cursor.",
        }),
      );
    }
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx
            .select({
              id: groups.id,
              name: groups.name,
              nameKey: groups.nameKey,
              description: groups.description,
              userIds: sql<
                string[]
              >`coalesce(json_agg(${roster.userId} order by ${roster.userId}) filter (where ${roster.userId} is not null), '[]'::json)`,
            })
            .from(groups)
            .leftJoin(
              roster,
              and(
                eq(roster.organizationId, groups.organizationId),
                eq(roster.groupId, groups.id),
              ),
            )
            .where(
              and(
                eq(groups.organizationId, session.activeOrganizationId),
                typeof after === "string"
                  ? gt(groups.nameKey, after)
                  : undefined,
              ),
            )
            .groupBy(groups.id)
            .orderBy(groups.nameKey)
            .limit(limit + 1),
      ),
    );
    const page = createCursorPage({
      rows,
      limit,
      cursorForItem: (group) => encodePaginationCursor([group.nameKey]),
    });
    return Result.ok({
      groups: page.items.map(projectGroup),
      nextCursor: page.nextCursor,
    });
  },
);

export default listGroups;
