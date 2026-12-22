import { Result } from "better-result";
import { and, asc, eq, gt, or } from "drizzle-orm";
import * as v from "valibot";

import {
  booleanFromString,
  numberFromString,
} from "@stll/api-contract/http-input";

import { allOf, anyOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db";
import { billingCodes } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { billingCodeOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { BillingCodeOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedBillingCodeId } from "@/api/lib/safe-id-boundaries";

export const readBillingCodesQuerySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.billingCodesPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
  type: v.optional(v.picklist(["task", "activity"])),
  active: v.optional(booleanFromString()),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the task and activity billing codes usable in a matter: its own " +
    "(scope matter) and the firm's (scope organization), ordered by sort " +
    "order then code, with cursor pagination. Filter by type (task or " +
    "activity) and by whether the code is still active.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  query: readBillingCodesQuerySchema,
} satisfies WorkspaceHandlerConfig;

type BillingCodeCursor = {
  sortOrder: number;
  code: string;
  id: SafeId<"billingCode">;
};

const decodeBillingCodeCursor = (cursor: string): BillingCodeCursor | null => {
  const parts = decodePaginationCursor(cursor);
  const sortOrder = parts?.at(0);
  const code = parts?.at(1);
  const id = parts?.at(2);

  if (
    typeof sortOrder !== "number" ||
    typeof code !== "string" ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }

  return { sortOrder, code, id: brandPersistedBillingCodeId(id) };
};

type ReadBillingCodesOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  /** Whose codes to list: a matter lists its own and the firm's. */
  owners: readonly BillingCodeOwner[];
  query: v.InferOutput<typeof readBillingCodesQuerySchema>;
};

/** One page of codes for the given owners; matter and firm lists share it. */
export const readBillingCodesForOwners = async function* ({
  safeDb,
  organizationId,
  owners,
  query,
}: ReadBillingCodesOptions) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.billingCodesPageSizeDefault,
  );

  const ownerConditions = owners.map((owner) =>
    billingCodeOwnerCondition(organizationId, owner),
  );
  const conditions = [anyOf(ownerConditions)];

  if (query.type) {
    conditions.push(eq(billingCodes.type, query.type));
  }
  if (query.active !== undefined) {
    conditions.push(eq(billingCodes.active, query.active));
  }
  if (query.cursor) {
    const cursor = decodeBillingCodeCursor(query.cursor);

    if (!cursor) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message: "Invalid cursor",
        }),
      );
    }

    const cursorCondition = or(
      gt(billingCodes.sortOrder, cursor.sortOrder),
      and(
        eq(billingCodes.sortOrder, cursor.sortOrder),
        gt(billingCodes.code, cursor.code),
      ),
      and(
        eq(billingCodes.sortOrder, cursor.sortOrder),
        eq(billingCodes.code, cursor.code),
        gt(billingCodes.id, cursor.id),
      ),
    );

    if (cursorCondition) {
      conditions.push(cursorCondition);
    }
  }

  const rows = yield* Result.await(
    safeDb((tx) =>
      tx
        .select({
          id: billingCodes.id,
          scope: billingCodes.scope,
          type: billingCodes.type,
          code: billingCodes.code,
          label: billingCodes.label,
          active: billingCodes.active,
          sortOrder: billingCodes.sortOrder,
        })
        .from(billingCodes)
        .where(allOf(conditions))
        .orderBy(
          asc(billingCodes.sortOrder),
          asc(billingCodes.code),
          asc(billingCodes.id),
        )
        .limit(limit + 1),
    ),
  );

  return Result.ok(
    createCursorPage({
      rows,
      limit,
      cursorForItem: (item) =>
        encodePaginationCursor([item.sortOrder, item.code, item.id]),
    }),
  );
};

const readBillingCodes = createSafeHandler(
  config,
  async function* ({ safeDb, session, workspaceId, query }) {
    return yield* readBillingCodesForOwners({
      safeDb,
      organizationId: session.activeOrganizationId,
      owners: [{ scope: "matter", workspaceId }, { scope: "organization" }],
      query,
    });
  },
);

export default readBillingCodes;
