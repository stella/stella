import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { rateTables } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { rateTableOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type LoadRateEntryOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  rateTableId: SafeId<"rateTable">;
  entryId: SafeId<"rateEntry">;
};

/** Load one line of an owner's rate table, 404 when either is missing. */
export const loadRateEntry = async ({
  tx,
  organizationId,
  owner,
  rateTableId,
  entryId,
}: LoadRateEntryOptions) =>
  await (async () => {
    const tables = await tx
      .select({ id: rateTables.id })
      .from(rateTables)
      .where(
        and(
          eq(rateTables.id, rateTableId),
          rateTableOwnerCondition(organizationId, owner),
        ),
      )
      .limit(1);

    if (tables.length === 0) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "rate_table_not_found",
          message: "Rate table not found",
        }),
      );
    }

    const existing = await tx.query.rateEntries.findFirst({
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
    });

    if (!existing) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "rate_entry_not_found",
          message: "Rate entry not found",
        }),
      );
    }

    return Result.ok(existing);
  })();
