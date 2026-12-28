import type { OnlineRepair } from "@/api/db/online-migration-connection";
import { INVOICE_STATUS } from "@/api/db/schema";
import {
  lockedBackfillBatch,
  pendingWhileAny,
  untilEmpty,
} from "@/api/lib/billing/invoice-repair-batch";

/**
 * Online repair behind migration 20261228030000_invoice_number_per_seller. A
 * number is used once per seller and document type; invoices issued before
 * that rule may repeat one. All but the earliest of such invoices are marked,
 * which only keeps them outside the rule: their number, their content and
 * their update time stay as they are.
 *
 * Completion reads the rows rather than a checkpoint, so a duplicate that a
 * server of an earlier release issues after a run is found by the next one.
 */

const REPAIR_NAME = "invoice-number-duplicates";

const issued = (alias: "e" | "i") =>
  `${alias}.invoice_number IS NOT NULL AND ${alias}.seller_profile_id IS NOT NULL AND (${alias}.status <> '${INVOICE_STATUS.DRAFT}' OR ${alias}.finalized_at IS NOT NULL)`;
const numberKey = (alias: "e" | "i") =>
  `public.stella_invoice_number_key(${alias}.invoice_number) COLLATE "C"`;
const issueOrder = (alias: "e" | "i") =>
  `(COALESCE(${alias}.finalized_at, ${alias}.created_at), ${alias}.id)`;

// Only an unmarked earlier invoice makes one a duplicate, so the earliest of
// each number is never marked, whatever a batch marks around it.
const UNMARKED_DUPLICATE = `NOT i.number_duplicate AND ${issued("i")} AND EXISTS (
  SELECT 1 FROM public.invoices e
  WHERE e.organization_id = i.organization_id
    AND e.seller_profile_id = i.seller_profile_id
    AND e.document_type = i.document_type
    AND ${numberKey("e")} = ${numberKey("i")}
    AND ${issued("e")}
    AND NOT e.number_duplicate
    AND ${issueOrder("e")} < ${issueOrder("i")}
)`;

export const INVOICE_NUMBER_DUPLICATE_REPAIR = {
  introducedBy: "20261228030000_invoice_number_per_seller",
  name: REPAIR_NAME,
  ...pendingWhileAny(
    `SELECT i.id FROM public.invoices i WHERE ${UNMARKED_DUPLICATE}`,
    "Issued invoices repeat a number of their seller unmarked",
  ),
  repair: async (connection) => {
    let marked = 0;
    const outcome = await untilEmpty(
      async () =>
        await lockedBackfillBatch(connection, {
          predicate: UNMARKED_DUPLICATE,
          repair: async (lockedIds) => {
            const rows = await connection.query(
              `UPDATE public.invoices i SET number_duplicate = true
               WHERE i.id = ANY(string_to_array($1, ',')::uuid[])
                 AND ${UNMARKED_DUPLICATE}
               RETURNING i.id`,
              [lockedIds],
            );
            marked += rows.length;
          },
        }),
    );
    // The migrate task's log is its stderr. The count alone: no number,
    // invoice or organization.
    process.stderr.write(
      `[migrate] ${REPAIR_NAME}: ${String(marked)} invoice(s) marked\n`,
    );
    return outcome;
  },
} satisfies OnlineRepair;
