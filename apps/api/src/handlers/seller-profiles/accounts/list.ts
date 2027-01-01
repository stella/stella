import { Result } from "better-result";
import { and, desc, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { allOf } from "@/api/db/predicates";
import { sellerProfiles, settlementAccounts } from "@/api/db/schema";
import { sellerProfileParams } from "@/api/handlers/seller-profiles/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedSettlementAccountId } from "@/api/lib/safe-id-boundaries";

type SettlementAccountRow = typeof settlementAccounts.$inferSelect;

const UNPROJECTED_SETTLEMENT_ACCOUNT_COLUMNS = [
  "organizationId",
  "archivedAt",
] as const satisfies readonly (keyof SettlementAccountRow)[];

const SETTLEMENT_ACCOUNT_LIST_COLUMNS = {
  id: settlementAccounts.id,
  sellerProfileId: settlementAccounts.sellerProfileId,
  label: settlementAccounts.label,
  currency: settlementAccounts.currency,
  scheme: settlementAccounts.scheme,
  iban: settlementAccounts.iban,
  bic: settlementAccounts.bic,
  accountNumber: settlementAccounts.accountNumber,
  sortCode: settlementAccounts.sortCode,
  routingNumber: settlementAccounts.routingNumber,
  accountType: settlementAccounts.accountType,
  bankName: settlementAccounts.bankName,
  isDefault: settlementAccounts.isDefault,
  createdAt: settlementAccounts.createdAt,
  updatedAt: settlementAccounts.updatedAt,
};

type MissingSettlementAccountColumn = UnprojectedColumns<
  SettlementAccountRow,
  typeof SETTLEMENT_ACCOUNT_LIST_COLUMNS,
  (typeof UNPROJECTED_SETTLEMENT_ACCOUNT_COLUMNS)[number]
>;
type UnexpectedSettlementAccountColumn = UnbackedProjectionKeys<
  SettlementAccountRow,
  typeof SETTLEMENT_ACCOUNT_LIST_COLUMNS,
  (typeof UNPROJECTED_SETTLEMENT_ACCOUNT_COLUMNS)[number]
>;

true satisfies MissingSettlementAccountColumn extends never ? true : never;
true satisfies UnexpectedSettlementAccountColumn extends never ? true : never;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List active operating settlement accounts for an issuer profile, newest first, with cursor pagination.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  params: sellerProfileParams,
  query: v.object({
    limit: v.optional(
      numberFromString(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(LIMITS.settlementAccountsPageSizeMax),
        ),
      ),
    ),
    cursor: v.optional(paginationCursorSchema()),
  }),
} satisfies HandlerConfig;

const cursorCodec = createTimestampIdCursorCodec({
  column: settlementAccounts.createdAt,
  brandId: brandPersistedSettlementAccountId,
});

export default createSafeRootHandler(
  config,
  async function* ({ params, query, safeDb, session }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.settlementAccountsPageSizeDefault,
    );
    const conditions = [
      eq(settlementAccounts.organizationId, session.activeOrganizationId),
      eq(settlementAccounts.sellerProfileId, params.sellerProfileId),
      isNull(settlementAccounts.archivedAt),
    ];
    if (query.cursor) {
      const cursor = cursorCodec.decode(query.cursor);
      if (!cursor) {
        return Result.err(
          new HandlerError({
            status: 400,
            code: "invalid_cursor",
            message: "Invalid cursor",
          }),
        );
      }
      const after = cursorCodec.keysetAfter({
        cursor,
        idColumn: settlementAccounts.id,
        direction: "descending",
      });
      if (after) {
        conditions.push(after);
      }
    }
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const [seller] = await tx
          .select({ id: sellerProfiles.id })
          .from(sellerProfiles)
          .where(
            and(
              eq(sellerProfiles.id, params.sellerProfileId),
              eq(sellerProfiles.organizationId, session.activeOrganizationId),
            ),
          )
          .limit(1);
        if (!seller) {
          return null;
        }
        return await tx
          .select({
            ...SETTLEMENT_ACCOUNT_LIST_COLUMNS,
            createdAtCursor: cursorCodec.cursorValue.as("created_at_cursor"),
          })
          .from(settlementAccounts)
          .where(allOf(conditions))
          .orderBy(
            desc(settlementAccounts.createdAt),
            desc(settlementAccounts.id),
          )
          .limit(limit + 1);
      }),
    );
    if (result === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "seller_profile_not_found",
          message: "Seller profile not found",
        }),
      );
    }
    const page = createCursorPage({
      rows: result,
      limit,
      cursorForItem: (row) => cursorCodec.encode(row.createdAtCursor, row.id),
    });
    return Result.ok({
      ...page,
      items: page.items.map(({ createdAtCursor: _cursor, ...row }) => row),
    });
  },
);
