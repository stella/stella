import { isNotNull } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { organizationSettings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

export const revisionSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
);
export const letterheadUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.ORGANIZATION,
);

// All stationery writes lock the same organization key. The DOCX stays out of
// the locked projection, even for replacement and removal.
export const lockDesignSettings = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const lock = await withAggregateRowQuery({
    aggregate: "organizationSettings",
    id: organizationId,
    tx,
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          organizationId: organizationSettings.organizationId,
          letterheadRevision: organizationSettings.letterheadRevision,
          savedDesigns: organizationSettings.savedDesigns,
          configured: isNotNull(organizationSettings.letterheadDocx).mapWith(
            Boolean,
          ),
        })
        .from(organizationSettings),
  });
  return lock.rows.at(0);
};
