import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import type { VatTreatment } from "@stll/invoicing";

import {
  BILLING_STATUS,
  entities,
  expenses,
  invoiceLines,
  invoices,
  timeEntries,
  vatRates,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import type addEntries from "@/api/handlers/invoices/entries/add";
import readInvoiceById from "@/api/handlers/invoices/get";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
  seedSellerProfile,
} from "@/api/tests/helpers/issuing-seller";

const INVOICE_DATE = "2026-02-02";

export type AddedWorkScenario = {
  seller: {
    country: string;
    vatId: string | null;
    vatPayer: boolean;
    archivedAt?: Date;
  } | null;
  buyer: { buyerCountry: string; buyerVatId: string | null };
  /** Null leaves the draft with its invoice date only. */
  taxableSupplyDate: string | null;
  /**
   * `hand_set_line`: one stored line at 12 % VAT. `no_lines`: an empty draft.
   * `before_lines`: a total stored before invoice lines, with attached work.
   */
  draft: "hand_set_line" | "no_lines" | "before_lines";
};

/** 21 % until 2026-02-01, then 23 %, with a lower rate beside them. */
const RATE_PERIODS = [
  {
    code: "standard",
    rateBps: 2100,
    validFrom: "2026-01-01",
    validTo: "2026-02-01",
  },
  { code: "later", rateBps: 2300, validFrom: "2026-02-01", validTo: null },
  { code: "reduced", rateBps: 1200, validFrom: "2026-01-01", validTo: null },
] as const;

const STORED_NET = 1000;
const TIME_AMOUNT = 12_000;
const EXPENSE_AMOUNT = 1500;

type LineState = {
  description: string;
  vatRateBps: number;
  vatTreatment: VatTreatment;
  netAmount: number;
  vatAmount: number;
  grossAmount: number;
};

const lineState = (
  description: string,
  netAmount: number,
  vat: Pick<LineState, "vatRateBps" | "vatTreatment">,
): LineState => {
  const vatAmount = (netAmount * vat.vatRateBps) / 10_000;
  return {
    description,
    ...vat,
    netAmount,
    vatAmount,
    grossAmount: netAmount + vatAmount,
  };
};

const invoiceState = (
  lines: readonly LineState[],
  /** Lines the totals count; a read of an older draft lists none of its own. */
  counted: readonly LineState[] = lines,
) => ({
  lines,
  net: counted.reduce((sum, line) => sum + line.netAmount, 0),
  vat: counted.reduce((sum, line) => sum + line.vatAmount, 0),
  gross: counted.reduce((sum, line) => sum + line.grossAmount, 0),
});

const STORED_LINE = lineState("Agreed charge", STORED_NET, {
  vatRateBps: 1200,
  vatTreatment: "domestic_vat",
});
const EARLIER_LINE = lineState("Earlier work", STORED_NET, {
  vatRateBps: 0,
  vatTreatment: "domestic_vat",
});

const seedSeller = async (
  { db, organizationId }: BillingWorkflow,
  seller: AddedWorkScenario["seller"],
) =>
  seller === null
    ? null
    : await seedSellerProfile(markRlsDatabase(db), organizationId, {
        legalName: "Example Legal",
        ...ISSUABLE_SELLER_PARTICULARS,
        ...seller,
        defaultCurrency: "USD",
        isDefault: false,
      });

type SeedDraftOptions = {
  scenario: AddedWorkScenario;
  sellerProfileId: SafeId<"sellerProfile"> | null;
};

const seedDraft = async (
  { db, organizationId, workspaceId, userId, scopedRead }: BillingWorkflow,
  { scenario, sellerProfileId }: SeedDraftOptions,
) => {
  const id = createSafeId<"invoice">();
  const scope = { organizationId, workspaceId };
  const stored = {
    hand_set_line: {
      netAmount: cents(STORED_LINE.netAmount),
      vatAmount: cents(STORED_LINE.vatAmount),
      totalAmount: cents(STORED_LINE.grossAmount),
    },
    no_lines: {
      netAmount: cents(0),
      vatAmount: cents(0),
      totalAmount: cents(0),
    },
    before_lines: { netAmount: null, totalAmount: cents(STORED_NET) },
  }[scenario.draft];
  await db.insert(invoices).values({
    ...scope,
    ...ISSUABLE_BUYER_PARTICULARS,
    ...scenario.buyer,
    ...stored,
    id,
    sellerProfileId,
    invoiceDate: INVOICE_DATE,
    taxableSupplyDate: scenario.taxableSupplyDate,
    currency: "USD",
  });
  if (scenario.draft === "hand_set_line") {
    // Invoice lines enforce RLS even on the table owner.
    await scopedRead(async (tx) => {
      await tx.insert(invoiceLines).values({
        ...scope,
        id: createSafeId<"invoiceLine">(),
        invoiceId: id,
        source: INVOICE_LINE_SOURCE.MANUAL,
        position: 0,
        quantity: "1",
        unitPrice: cents(STORED_NET),
        description: STORED_LINE.description,
        vatRateBps: STORED_LINE.vatRateBps,
        vatTreatment: STORED_LINE.vatTreatment,
        netAmount: cents(STORED_LINE.netAmount),
        vatAmount: cents(STORED_LINE.vatAmount),
        grossAmount: cents(STORED_LINE.grossAmount),
      });
    });
  }
  if (scenario.draft === "before_lines") {
    await db.insert(timeEntries).values({
      ...scope,
      id: createSafeId<"timeEntry">(),
      userId,
      invoiceId: id,
      status: BILLING_STATUS.BILLED,
      dateWorked: "2026-01-02",
      timezoneId: "UTC",
      narrative: EARLIER_LINE.description,
      durationMinutes: 60,
      billedMinutes: 60,
      rateAtEntry: cents(STORED_NET),
      currency: "USD",
    });
  }
  return id;
};

const seedApprovedWork = async ({
  db,
  organizationId,
  workspaceId,
  userId,
}: BillingWorkflow) => {
  const approved = {
    organizationId,
    workspaceId,
    userId,
    status: BILLING_STATUS.APPROVED,
    currency: "USD",
  };
  const timeEntryId = createSafeId<"timeEntry">();
  await db.insert(timeEntries).values({
    ...approved,
    id: timeEntryId,
    dateWorked: "2026-01-20",
    timezoneId: "UTC",
    narrative: "Review lease",
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(TIME_AMOUNT),
  });
  const matterId = createSafeId<"entity">();
  await db.insert(entities).values({
    id: matterId,
    workspaceId,
    kind: "document",
    name: "Lease",
  });
  const expenseId = createSafeId<"expense">();
  await db.insert(expenses).values({
    ...approved,
    id: expenseId,
    matterId,
    category: "filing_fee",
    description: "Filing",
    dateIncurred: "2026-01-20",
    amount: cents(EXPENSE_AMOUNT),
  });
  return { timeEntryId, expenseId };
};

/** Lines and totals as `invoices.get` answers them. */
const readInvoice = async (
  { context, workspaceId }: BillingWorkflow,
  invoiceId: SafeId<"invoice">,
) => {
  const answer = await readInvoiceById.handler(
    createTestHandlerContext<Parameters<typeof readInvoiceById.handler>[0]>({
      ...context("GET", "owner", { invoiceId }),
      params: { workspaceId, invoiceId },
    }),
  );
  if (!("lines" in answer)) {
    return panic("The invoice could not be read", answer);
  }
  return {
    lines: answer.lines.map((line) => ({
      description: line.description,
      vatRateBps: line.vatRateBps,
      vatTreatment: line.vatTreatment,
      netAmount: line.netAmount,
      vatAmount: line.vatAmount,
      grossAmount: line.grossAmount,
    })),
    net: answer.totals.netAmountMinor,
    vat: answer.totals.vatAmountMinor,
    gross: answer.totals.grossAmountMinor,
  };
};

/**
 * A draft to add approved work to, beside a second draft that has no seller
 * profile, in an organization with changing VAT rates.
 */
export const withAddedWorkWorkflow = async (
  databaseUrl: string,
  run: (fixture: AddedWork) => Promise<void>,
  scenario: AddedWorkScenario,
) =>
  await withBillingWorkflow(databaseUrl, "invoices", async (workflow) => {
    await run(await prepareAddedWork(workflow, scenario));
  });

const prepareAddedWork = async (
  workflow: BillingWorkflow,
  scenario: AddedWorkScenario,
) => {
  const { organizationId, workspaceId, userId, context, scopedRead } = workflow;
  // VAT rates enforce RLS even on the table owner.
  await scopedRead(async (tx) => {
    await tx.insert(vatRates).values(
      RATE_PERIODS.map((period) => ({
        ...period,
        id: createSafeId<"vatRate">(),
        organizationId,
        name: period.code,
      })),
    );
  });
  const target = await seedDraft(workflow, {
    scenario,
    sellerProfileId: await seedSeller(workflow, scenario.seller),
  });
  const sellerless = await seedDraft(workflow, {
    scenario: { ...scenario, draft: "hand_set_line" },
    sellerProfileId: null,
  });
  const { timeEntryId, expenseId } = await seedApprovedWork(workflow);

  const input = (
    role: "intern" | "owner" = "owner",
    draft: "target" | "sellerless" = "target",
  ) => {
    const invoiceId = draft === "target" ? target : sellerless;
    return createTestHandlerContext<Parameters<typeof addEntries.handler>[0]>({
      ...context("POST", role, {
        invoiceId,
        child: { path: "/entries", route: "/entries" },
      }),
      params: { workspaceId, invoiceId },
      body: { timeEntryIds: [timeEntryId], expenseIds: [expenseId] },
    });
  };

  const read = async () => ({
    target: await readInvoice(workflow, target),
    sellerless: await readInvoice(workflow, sellerless),
    work: await workflow.scopedRead(async (tx) => [
      ...(await tx
        .select({
          status: timeEntries.status,
          invoiceId: timeEntries.invoiceId,
        })
        .from(timeEntries)
        .where(eq(timeEntries.id, timeEntryId))),
      ...(await tx
        .select({ status: expenses.status, invoiceId: expenses.invoiceId })
        .from(expenses)
        .where(eq(expenses.id, expenseId))),
    ]),
    audited: await workflow.scopedRead(async (tx) => {
      const events = await workflow.readEvents(tx);
      return new Set(
        events.map((event) => `${event.action}:${event.resourceId}`),
      );
    }),
  });

  const kept = {
    hand_set_line: [STORED_LINE],
    no_lines: [],
    before_lines: [EARLIER_LINE],
  }[scenario.draft];
  const neighbour = invoiceState([STORED_LINE]);
  const waiting = { status: BILLING_STATUS.APPROVED, invoiceId: null };
  const billed = { status: BILLING_STATUS.BILLED, invoiceId: target };
  return {
    userId,
    input,
    read,
    before: {
      target: invoiceState(scenario.draft === "before_lines" ? [] : kept, kept),
      sellerless: neighbour,
      work: [waiting, { ...waiting }],
      audited: new Set<string>(),
    },
    /** What the draft holds once the work is on it at the given VAT. */
    billedAt: (vat: Pick<LineState, "vatRateBps" | "vatTreatment">) => {
      const state = invoiceState([
        ...kept,
        lineState("Review lease", TIME_AMOUNT, vat),
        lineState("Filing", EXPENSE_AMOUNT, vat),
      ]);
      return {
        success: { totalAmount: state.gross },
        after: {
          target: state,
          sellerless: neighbour,
          work: [billed, { ...billed }],
          audited: new Set(
            [target, timeEntryId, expenseId].map(
              (resourceId) => `${AUDIT_ACTION.UPDATE}:${resourceId}`,
            ),
          ),
        },
      };
    },
  };
};

type AddedWork = Awaited<ReturnType<typeof prepareAddedWork>>;

/** The VAT added work is expected to take. */
export type AddedWorkVat = Parameters<AddedWork["billedAt"]>[0];

/** The answer to adding work that is already on an invoice. */
export const ALREADY_BILLED_REFUSAL = {
  code: 400,
  response: {
    message:
      "All time entries must be approved, billable, and not already on an invoice",
  },
};
