import type { OnlineRepair } from "@/api/db/online-migration-connection";
import {
  lockedBackfillBatch,
  pendingWhileAny,
  untilEmpty,
} from "@/api/lib/billing/invoice-repair-batch";

/**
 * Online repair behind migration 20261210184104_invoice_corrections, which
 * records the invoice each series number was allocated to. A number given
 * out before then is linked to the one issued invoice holding it. When several
 * invoices of the organization hold the same number (one of them typed it by
 * hand), the owner cannot be told apart, so the allocation stays unlinked
 * and is never released. Should the series' own invoice be deleted before
 * the link lands, the number stays allocated and the remaining holder is
 * linked: it is then the only invoice with that number, so its own deletion
 * may release it.
 */

const UNLINKED_ALLOCATION = `EXISTS (
  SELECT 1 FROM public.number_series_allocations a
  WHERE a.organization_id = i.organization_id
    AND a.document_type = i.document_type
    AND a.number = i.invoice_number
    AND a.invoice_id IS NULL
)`;
const SOLE_HOLDER = `NOT EXISTS (
  SELECT 1 FROM public.invoices o
  WHERE o.organization_id = i.organization_id
    AND o.invoice_number = i.invoice_number
    AND o.id <> i.id
)`;
const OWNER_PREDICATE = `i.invoice_number IS NOT NULL AND i.finalized_at IS NOT NULL AND ${UNLINKED_ALLOCATION} AND ${SOLE_HOLDER}`;
const UNLINKED_OWNERS = `SELECT i.id FROM public.invoices i WHERE ${OWNER_PREDICATE}`;

export const NUMBER_ALLOCATION_OWNER_BACKFILL = {
  introducedBy: "20261210184104_invoice_corrections",
  name: "number-allocation-owner",
  ...pendingWhileAny(
    UNLINKED_OWNERS,
    "Allocated invoice numbers lack their invoice",
  ),
  repair: async (connection) =>
    await untilEmpty(
      async () =>
        await lockedBackfillBatch(connection, {
          predicate: OWNER_PREDICATE,
          // The batch holds these invoices' locks, the ones a delete takes
          // before it releases a number; the predicate is checked again.
          repair: async (lockedIds) => {
            await connection.query(
              `UPDATE public.number_series_allocations a SET invoice_id = i.id
               FROM public.invoices i
               WHERE i.id = ANY(string_to_array($1, ',')::uuid[])
                 AND ${OWNER_PREDICATE}
                 AND a.organization_id = i.organization_id
                 AND a.document_type = i.document_type
                 AND a.number = i.invoice_number
                 AND a.invoice_id IS NULL
               RETURNING a.invoice_id AS id`,
              [lockedIds],
            );
          },
        }),
    ),
} satisfies OnlineRepair;
