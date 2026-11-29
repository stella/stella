import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { rateTables } from "@/api/db/schema";
import { rateTableOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type LoadRateEntryOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  rateTableId: SafeId<"rateTable">;
  entryId: SafeId<"rateEntry">;
};

/** Load one line of an owner's rate table, 404 when either is missing. */
export const loadRateEntry = async ({
  safeDb,
  organizationId,
  owner,
  rateTableId,
  entryId,
}: LoadRateEntryOptions) =>
  await Result.gen(async function* () {
    const tables = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({ id: rateTables.id })
          .from(rateTables)
          .where(
            and(
              eq(rateTables.id, rateTableId),
              rateTableOwnerCondition(organizationId, owner),
            ),
          )
          .limit(1),
      ),
    );

    if (tables.length === 0) {
      return Result.err(
        new HandlerError({ status: 404, message: "Rate table not found" }),
      );
    }

    const existing = yield* Result.await(
      safeDb((tx) =>
        tx.query.rateEntries.findFirst({
          where: {
            id: { eq: entryId },
            rateTableId: { eq: rateTableId },
          },
          columns: {
            id: true,
            userId: true,
            role: true,
            activityCodeId: true,
            hourlyRate: true,
            effectiveFrom: true,
            effectiveTo: true,
          },
        }),
      ),
    );

    if (!existing) {
      return Result.err(
        new HandlerError({ status: 404, message: "Rate entry not found" }),
      );
    }

    return Result.ok(existing);
  });
