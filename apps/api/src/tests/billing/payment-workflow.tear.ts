import "@/api/tests/setup-env";
import { choice, expect, host, test } from "@anomaly/tear/mbt";

import { INVOICE_STATUS, invoices } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { executeRowsSafeDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { getRlsFixture } from "@/api/tests/security/rls-fixture";

import {
  createPaymentWorkflow,
  initialPaymentSnapshot,
  INVOICE_TOTAL,
  nextPaymentSnapshot,
  PAYMENT_DAY,
  PAYMENT_TIME,
  type PaymentAction,
  transferFor,
} from "./payment-workflow";

// Each trial owns its invoice. Keep the fixture for the host process so
// rebuilding the schema is paid once, including during shrinking.
let fixture: ReturnType<typeof getRlsFixture> | undefined;

const ISSUED = INVOICE_STATUS.SENT;
const initial = () => initialPaymentSnapshot(ISSUED);
const open = async () => {
  fixture ??= getRlsFixture();
  const { testDb, ids } = await fixture;
  const invoiceId = createSafeId<"invoice">();
  const scope = {
    invoiceId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
  };
  await testDb.insert(invoices).values({
    id: invoiceId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    invoiceNumber: `INV-${invoiceId}`,
    invoiceDate: PAYMENT_DAY,
    currency: "EUR",
    status: ISSUED,
    totalAmount: cents(INVOICE_TOTAL),
    sentAt: PAYMENT_TIME,
  });
  const run = createPaymentWorkflow(
    executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1)),
    {
      ...scope,
      now: PAYMENT_TIME,
      // The PostgreSQL schedule exercises the audit recorder. Keep the
      // embedded database focused on payment writes and their rollback.
      recordAuditEvent: async () => await Promise.resolve(),
    },
  );
  return { run, last: initial() };
};

const payments = host<
  Awaited<ReturnType<typeof open>>,
  PaymentAction,
  PaymentAction,
  ReturnType<typeof initial>
>({
  open,
  async act(app, action) {
    app.last = await app.run(action);
    return action;
  },
  observe: (app) => app.last,
});

export default test<
  PaymentAction,
  { step: number; expected: ReturnType<typeof initial> },
  { payments: typeof payments }
>({
  id: "invoice-payment-recovery",
  hosts: { payments },
  maxSteps: 8,
  state: () => ({ step: 0, expected: initial() }),
  choices({ state }) {
    const transfer = transferFor(state.step);
    return [
      choice<PaymentAction>({ type: "record", amount: 4000, transfer }),
      choice<PaymentAction>({ type: "record", amount: 6000, transfer }),
      choice<PaymentAction>({
        type: "record",
        amount: INVOICE_TOTAL,
        transfer,
      }),
      choice<PaymentAction>({ type: "interrupt", amount: 6000, transfer }),
      ...state.expected.ledger.map(({ transfer: reference }) =>
        choice<PaymentAction>({ type: "void", transfer: reference }),
      ),
    ];
  },
  act(w, action) {
    w.state.step++;
    w.state.expected = nextPaymentSnapshot(w.state.expected, action, ISSUED);
    w.hosts.payments.send(action);
  },
  check({ state: { expected }, snapshots: { payments: actual } }) {
    expect(actual.outcome, "payment-decision").toEqual(expected.outcome);
    expect(actual.ledger, "recorded-and-voided-transfers").toEqual(
      expected.ledger,
    );
    expect([actual.status, actual.hasPaidDate], "invoice-settlement").toEqual([
      expected.status,
      expected.hasPaidDate,
    ]);
  },
});
