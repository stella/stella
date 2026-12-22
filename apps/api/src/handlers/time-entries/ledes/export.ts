import { Result } from "better-result";
import { eq, ne } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { moneyExportSchema } from "@stll/api-contract/billing-money";
import { MoneyTotals, timeEntryAmount } from "@stll/money";
import type { CentsAmount } from "@stll/money";
import { withBillingRead } from "@stll/permissions";
import { Temporal, todayFor } from "@stll/time";

import { allOf } from "@/api/db/predicates";
import { BILLING_STATUS, timeEntries } from "@/api/db/schema";
import {
  loadTimekeeperNames,
  timeEntryExportConditions,
  timeEntryExportQuerySchema,
} from "@/api/handlers/time-entries/export-query";
import type { TimeEntryExportHandlerProps } from "@/api/handlers/time-entries/export-query";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import { exportAmountText } from "@/api/lib/billing/export-amount";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { readOrganizationTimeZone } from "@/api/lib/organization-time-zone";

/**
 * Neutralize a user-controlled value for a LEDES 1998B field. The format is
 * pipe-delimited with one record per line and has no quoting mechanism, so a
 * value containing a pipe or a line break would split a field or inject a
 * spurious record. Replace those delimiters with spaces.
 */
export const escapeLedesField = (value: string): string =>
  value.replace(/[\r\n|]/gu, " ");

type LedesLineItem = {
  matterId: SafeId<"workspace">;
  dateWorked: string;
  totalCents: CentsAmount;
  currency: string;
  hours: number;
  taskCode: string;
  activityCode: string;
  userId: string;
  narrative: string;
  rateAtEntry: number;
  userName: string;
};

/**
 * Generates a LEDES 1998B formatted export.
 * LEDES 1998B uses pipe-delimited lines with a fixed header row.
 */
export const exportLedesHandler = async ({
  scopedDb,
  workspaceId,
  organizationId,
  query,
  at = Temporal.Now.instant(),
}: TimeEntryExportHandlerProps) => {
  const conditions = timeEntryExportConditions({ workspaceId, query });

  // LEDES 1998B is a client e-billing file: it must contain only billable,
  // charged line items, never internal non-billable or written-off time.
  conditions.push(eq(timeEntries.billable, true));
  conditions.push(eq(timeEntries.noCharge, false));
  conditions.push(ne(timeEntries.status, BILLING_STATUS.WRITTEN_OFF));

  const { rows, timeZone } = await scopedDb(async (tx) => ({
    timeZone: await readOrganizationTimeZone(tx, organizationId),
    rows: await tx
      .select({
        id: timeEntries.id,
        activityGroup: timeEntries.activityGroup,
        userId: timeEntries.userId,
        dateWorked: timeEntries.dateWorked,
        durationMinutes: timeEntries.durationMinutes,
        billedMinutes: timeEntries.billedMinutes,
        rateAtEntry: timeEntries.rateAtEntry,
        currency: timeEntries.currency,
        narrative: timeEntries.narrative,
        invoiceNarrative: timeEntries.invoiceNarrative,
        billable: timeEntries.billable,
        noCharge: timeEntries.noCharge,
        status: timeEntries.status,
        taskCode: timeEntries.taskCode,
        activityCode: timeEntries.activityCode,
      })
      .from(timeEntries)
      .where(allOf(conditions))
      .orderBy(timeEntries.dateWorked)
      .limit(LIMITS.exportRowLimit),
  }));

  const userMap = await loadTimekeeperNames({
    scopedDb,
    organizationId,
    rows,
  });

  // LEDES 1998B header
  const header =
    "INVOICE_DATE|INVOICE_NUMBER|CLIENT_ID" +
    "|LAW_FIRM_MATTER_ID" +
    "|INVOICE_TOTAL|BILLING_START_DATE|BILLING_END_DATE" +
    "|INVOICE_DESCRIPTION|LINE_ITEM_NUMBER" +
    "|EXP/FEE/INV_ADJ_TYPE" +
    "|LINE_ITEM_NUMBER_OF_UNITS" +
    "|LINE_ITEM_ADJUSTMENT_AMOUNT" +
    "|LINE_ITEM_TOTAL|LINE_ITEM_DATE" +
    "|LINE_ITEM_TASK_CODE" +
    "|LINE_ITEM_EXPENSE_CODE|LINE_ITEM_ACTIVITY_CODE" +
    "|TIMEKEEPER_ID|LINE_ITEM_DESCRIPTION" +
    "|LAW_FIRM_ID|LINE_ITEM_UNIT_COST|TIMEKEEPER_NAME" +
    "|LINE_ITEM_TASK_DESCRIPTION" +
    "|LINE_ITEM_ACTIVITY_DESCRIPTION[]";

  // First pass: apply the same billing-integrity guard as the SQL filter
  // (defensive: a non-billable, no-charge, or written-off entry must never
  // produce a charged line), then collect the per-line data needed both to
  // compute the invoice-level aggregates and to emit each row.
  const lineItems: LedesLineItem[] = [];

  for (const row of rows) {
    if (
      row.activityGroup !== TIME_ENTRY_ACTIVITY_GROUP.CLIENT ||
      !row.billable ||
      row.noCharge ||
      row.status === BILLING_STATUS.WRITTEN_OFF
    ) {
      continue;
    }
    if (row.currency === UNPRICED_TIME_ENTRY_CURRENCY) {
      return Result.err(
        new HandlerError({
          status: 400,
          message:
            "LEDES export contains time entries without an effective rate",
        }),
      );
    }
    const totalCents = timeEntryAmount(row);
    const userName = escapeLedesField(
      row.userId ? (userMap.get(row.userId) ?? "") : "",
    );
    const narrative = escapeLedesField(row.invoiceNarrative ?? row.narrative);

    lineItems.push({
      matterId: workspaceId,
      dateWorked: row.dateWorked,
      totalCents,
      currency: row.currency,
      hours: row.billedMinutes / 60,
      taskCode: escapeLedesField(row.taskCode ?? ""),
      activityCode: escapeLedesField(row.activityCode ?? ""),
      userId: row.userId ?? "",
      narrative,
      rateAtEntry: row.rateAtEntry,
      userName,
    });
  }

  // Invoice-level aggregates: INVOICE_TOTAL is the total for the whole
  // invoice/batch (not a single line), and BILLING_START_DATE/
  // BILLING_END_DATE are the min/max dates across the included lines. Per
  // the LEDES 1998B spec, both are repeated identically on every row.
  // Currency is a per-entry column, so accumulate through MoneyTotals: it
  // buckets by currency and makes a cross-currency sum structurally
  // unreachable.
  let billingStart = "";
  let billingEnd = "";
  const invoiceTotals = new MoneyTotals();
  for (const item of lineItems) {
    if (!billingStart || item.dateWorked < billingStart) {
      billingStart = item.dateWorked;
    }
    if (!billingEnd || item.dateWorked > billingEnd) {
      billingEnd = item.dateWorked;
    }
    invoiceTotals.add(item.currency, item.totalCents);
  }

  // LEDES 1998B has no currency field, so a mixed-currency batch cannot be
  // represented at all: there is no honest value to put in INVOICE_TOTAL.
  const totalsEntries = invoiceTotals.entries();
  if (totalsEntries.length > 1) {
    const currencies = totalsEntries.map((entry) => entry.currency).join(", ");
    return Result.err(
      new HandlerError({
        status: 400,
        message: `LEDES 1998B cannot represent a batch spanning multiple currencies (${currencies}); export a single currency at a time by narrowing the date or matter filters`,
      }),
    );
  }
  // One currency for the whole batch, enforced above, so the invoice total
  // scales by that currency's exponent like every line does.
  const invoiceTotal = totalsEntries.at(0);
  const invoiceTotalFormatted = invoiceTotal
    ? exportAmountText(invoiceTotal.amountCents, invoiceTotal.currency)
    : "0.00";
  const billingStartFormatted = billingStart.replace(/-/gu, "");
  const billingEndFormatted = billingEnd.replace(/-/gu, "");

  const lines = ["LEDES1998B[]", header];
  // The invoice is dated on the organization's day, not the server's.
  const invoiceDate = todayFor(timeZone, at).toString().replace(/-/gu, "");

  let lineItemNumber = 0;

  for (const item of lineItems) {
    lineItemNumber++;
    const dateFormatted = item.dateWorked.replace(/-/gu, "");

    lines.push(
      `${[
        invoiceDate,
        "", // INVOICE_NUMBER
        "", // CLIENT_ID
        item.matterId,
        invoiceTotalFormatted,
        billingStartFormatted,
        billingEndFormatted,
        "", // INVOICE_DESCRIPTION
        String(lineItemNumber),
        "F", // FEE type
        item.hours.toFixed(2),
        "0.00", // ADJUSTMENT
        exportAmountText(item.totalCents, item.currency),
        dateFormatted,
        item.taskCode,
        "", // EXPENSE_CODE
        item.activityCode,
        item.userId,
        item.narrative,
        "", // LAW_FIRM_ID
        exportAmountText(item.rateAtEntry, item.currency),
        item.userName,
        "", // TASK_DESCRIPTION
        "", // ACTIVITY_DESCRIPTION
      ].join("|")}[]`,
    );
  }

  return Result.ok(lines.join("\n"));
};

const config = {
  effect: "unverified",
  moneyResponse: moneyExportSchema,
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  description:
    "Export a matter's client time entries as a LEDES 1998B e-billing file. Only " +
    "billable, charged, not-written-off entries are included, so the " +
    "selection is narrower than the CSV export of the same filters. Refused " +
    "when an included entry has no effective rate, or when the selection " +
    "spans more than one currency, which the format cannot represent.",
  permissions: withBillingRead({ timeEntry: ["approve"] }),
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  query: timeEntryExportQuerySchema,
} satisfies WorkspaceHandlerConfig;

const exportLedes = createSafeHandler(
  config,
  async function* ({ query, scopedDb, session, workspaceId }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await exportLedesHandler({
            workspaceId,
            organizationId: session.activeOrganizationId,
            query,
            scopedDb,
          }),
      ),
    );

    return response;
  },
);

export default exportLedes;
