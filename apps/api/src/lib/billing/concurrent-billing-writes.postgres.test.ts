import { panic } from "better-result";
import { describe, expect, setSystemTime, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  BILLING_STATUS,
  billingCodes,
  entities,
  expenses,
  invoiceLines,
  invoices,
  timeEntries,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import createBillingCode from "@/api/handlers/billing-codes/create";
import createExpense from "@/api/handlers/expenses/create";
import updateExpense from "@/api/handlers/expenses/update";
import createInvoice from "@/api/handlers/invoices/create";
import addEntries from "@/api/handlers/invoices/entries/add";
import { AUDIT_ACTION, type AuditRecorder } from "@/api/lib/audit-log";
import { INVOICE_ENTRIES_MODIFIED_MESSAGE } from "@/api/lib/billing/invoice-concurrent-modification";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { seedIssuingSeller } from "@/api/tests/helpers/issuing-seller";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const WORKED_ON = "2026-01-02";
const NOW = new Date("2026-01-05T09:00:00Z");

type TwoAtOnce<First, Second> = {
  /** Records with the recorder it is given; its rows are written by then. */
  first: (hold: (record: AuditRecorder) => AuditRecorder) => Promise<First>;
  second: () => Promise<Second>;
};

/**
 * Starts the second write while the first one's transaction is still open, and
 * lets the first commit only once Postgres names it as what the second waits for.
 */
const twoAtOnce = async <First, Second>({
  first,
  second,
}: TwoAtOnce<First, Second>) => {
  let waiting: Promise<Second> | undefined;
  const hold =
    (record: AuditRecorder): AuditRecorder =>
    async (tx, event) => {
      await record(tx, event);
      if (waiting !== undefined) {
        return;
      }
      waiting = second();
      // A recorder's transaction only selects and inserts, so the count is read
      // as the one column of a one-row select.
      const onHolder = async (text: string) =>
        await tx
          .select({ waiters: sql<number>`(${sql.raw(text)})` })
          .from(sql`(VALUES (1)) AS once`);
      await waitForExternalState({
        description: "the second write waits on the first",
        read: async () => (await countHeldLockWaiters(onHolder)) > 0,
      });
    };
  try {
    const answered = await first(hold);
    return {
      first: answered,
      second: await (waiting ?? panic("The first write recorded nothing")),
    };
  } finally {
    await waiting;
  }
};

const seedApprovedWork = async ({
  db,
  organizationId,
  workspaceId,
  userId,
}: BillingWorkflow) => {
  const scope = { organizationId, workspaceId, userId };
  const matterId = createSafeId<"entity">();
  const timeEntryId = createSafeId<"timeEntry">();
  const expenseId = createSafeId<"expense">();
  const draftId = createSafeId<"invoice">();
  await db.insert(entities).values({
    id: matterId,
    workspaceId,
    kind: "document",
    name: "Lease",
  });
  await db.insert(timeEntries).values({
    ...scope,
    id: timeEntryId,
    dateWorked: WORKED_ON,
    timezoneId: "UTC",
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(12_000),
    currency: "USD",
    status: BILLING_STATUS.APPROVED,
    narrative: "Review lease",
  });
  await db.insert(expenses).values({
    ...scope,
    id: expenseId,
    matterId,
    dateIncurred: WORKED_ON,
    amount: cents(1500),
    currency: "USD",
    category: "filing_fee",
    description: "Filing",
    status: BILLING_STATUS.APPROVED,
  });
  await db.insert(invoices).values({
    id: draftId,
    organizationId,
    workspaceId,
    invoiceDate: WORKED_ON,
    currency: "USD",
    sellerProfileId: await seedIssuingSeller(
      markRlsDatabase(db),
      organizationId,
    ),
  });
  return { timeEntryId, expenseId, draftId };
};

type BillNewOptions = {
  workspaceId: BillingWorkflow["workspaceId"];
  selected: {
    timeEntryIds: SafeId<"timeEntry">[];
    expenseIds: SafeId<"expense">[];
  };
  hold: (record: AuditRecorder) => AuditRecorder;
};
const billNew = async (
  context: BillingWorkflow["context"],
  { workspaceId, selected, hold }: BillNewOptions,
) => {
  const request = context("PUT", "owner");
  return await createInvoice.handler(
    createTestHandlerContext<Parameters<typeof createInvoice.handler>[0]>({
      ...request,
      audit: hold(request.audit),
      params: { workspaceId },
      body: v.parse(createInvoice.config.body, {
        invoiceDate: WORKED_ON,
        currency: "USD",
        ...selected,
      }),
    }),
  );
};

if (!databaseUrl || !runPostgres) {
  describe.skip("two billing writes at once (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("two billing writes at once (postgres)", () => {
    for (const work of ["hour", "expense"] as const) {
      for (const [winner, contender] of [
        ["new invoice", "open draft"],
        ["open draft", "new invoice"],
        ["new invoice", "new invoice"],
      ] as const) {
        // timeout: Two PostgreSQL sessions bill the same work through a lock barrier.
        test(`approved work is billed once (${work}, ${winner} before ${contender})`, async () => {
          await withBillingWorkflow(
            databaseUrl,
            "invoices",
            async (fixture, contextFor) => {
              const { timeEntryId, expenseId, draftId } =
                await seedApprovedWork(fixture);
              const { workspaceId, db } = fixture;
              const ownContext = contextFor("invoices", "own");
              const selected =
                work === "hour"
                  ? { timeEntryIds: [timeEntryId], expenseIds: [] }
                  : { timeEntryIds: [], expenseIds: [expenseId] };
              const unheld = (record: AuditRecorder) => record;

              const bill = async (
                context: BillingWorkflow["context"],
                hold: typeof unheld,
              ) => await billNew(context, { workspaceId, selected, hold });
              const attach = async (
                context: BillingWorkflow["context"],
                hold: typeof unheld,
              ) => {
                const request = context("POST", "owner", {
                  invoiceId: draftId,
                  child: { path: "/entries", route: "/entries" },
                });
                return await addEntries.handler(
                  createTestHandlerContext<
                    Parameters<typeof addEntries.handler>[0]
                  >({
                    ...request,
                    audit: hold(request.audit),
                    params: { workspaceId, invoiceId: draftId },
                    body: selected,
                  }),
                );
              };
              const first = winner === "new invoice" ? bill : attach;
              const second = contender === "new invoice" ? bill : attach;

              const answers = await twoAtOnce({
                first: async (hold) => await first(fixture.context, hold),
                second: async () => await second(ownContext, unheld),
              });

              const drafts = await db
                .select({
                  id: invoices.id,
                  totalAmount: invoices.totalAmount,
                })
                .from(invoices)
                .where(eq(invoices.workspaceId, workspaceId));
              const amount = work === "hour" ? 12_000 : 1500;
              const billedOn =
                winner === "open draft"
                  ? draftId
                  : (drafts.find(({ id }) => id !== draftId)?.id ??
                    panic(`No new invoice: ${JSON.stringify(answers.first)}`));
              expect(answers.first).toMatchObject({ totalAmount: amount });
              expect(answers.second).toMatchObject({ code: 409 });
              if (contender === "new invoice") {
                expect(answers.second).toMatchObject({
                  response: {
                    code:
                      work === "hour"
                        ? "time_entry_invoiced"
                        : "expense_invoiced",
                    existingInvoice: { workspaceId, invoiceId: billedOn },
                  },
                });
              }
              expect(
                new Map(drafts.map((row) => [row.id, row.totalAmount])),
              ).toEqual(
                new Map([
                  [draftId, cents(0)],
                  [billedOn, cents(amount)],
                ]),
              );
              const lines = await fixture.scopedRead(
                async (tx) =>
                  await tx
                    .select({
                      invoiceId: invoiceLines.invoiceId,
                      timeEntryId: invoiceLines.timeEntryId,
                      expenseId: invoiceLines.expenseId,
                    })
                    .from(invoiceLines)
                    .where(eq(invoiceLines.workspaceId, workspaceId)),
              );
              expect(lines).toEqual([
                {
                  invoiceId: billedOn,
                  timeEntryId: work === "hour" ? timeEntryId : null,
                  expenseId: work === "expense" ? expenseId : null,
                },
              ]);
              const source = work === "hour" ? timeEntries : expenses;
              expect(
                await db
                  .select({
                    invoiceId: source.invoiceId,
                    status: source.status,
                  })
                  .from(source)
                  .where(
                    eq(source.id, work === "hour" ? timeEntryId : expenseId),
                  ),
              ).toEqual([
                { invoiceId: billedOn, status: BILLING_STATUS.BILLED },
              ]);
            },
          );
        }, 30_000);
      }
    }

    // timeout: A second PostgreSQL session writes while the first holds its transaction open.
    test("an expense that moves to another currency while it is being billed stops the whole invoice", async () => {
      await withBillingWorkflow(
        databaseUrl,
        "invoices",
        async (fixture, contextFor) => {
          const { timeEntryId, expenseId, draftId } =
            await seedApprovedWork(fixture);
          const { workspaceId, db } = fixture;
          const editor = contextFor("expenses", "own");
          const edits: unknown[] = [];

          // The hours are recorded after the checks and before the expense is
          // taken, which is where the edit lands.
          const answer = await billNew(fixture.context, {
            workspaceId,
            selected: { timeEntryIds: [timeEntryId], expenseIds: [expenseId] },
            hold: (record) => async (tx, event) => {
              await record(tx, event);
              if (edits.length > 0) {
                return;
              }
              edits.push(
                await updateExpense.handler(
                  createTestHandlerContext<
                    Parameters<typeof updateExpense.handler>[0]
                  >({
                    ...editor("PATCH", "owner"),
                    body: { id: expenseId, currency: "EUR" },
                  }),
                ),
              );
            },
          });

          expect(edits).toEqual([{ id: expenseId }]);
          expect(answer).toMatchObject({
            code: 409,
            response: { message: INVOICE_ENTRIES_MODIFIED_MESSAGE },
          });
          expect(
            await db
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.workspaceId, workspaceId)),
          ).toEqual([{ id: draftId }]);
          const unbilled = { invoiceId: null, status: BILLING_STATUS.APPROVED };
          expect(
            await db.query.timeEntries.findFirst({
              where: { id: { eq: timeEntryId } },
            }),
          ).toMatchObject(unbilled);
          expect(
            await db.query.expenses.findFirst({
              where: { id: { eq: expenseId } },
            }),
          ).toMatchObject({ ...unbilled, currency: "EUR" });
          // Only the edit is in the history; the invoice left no entry.
          expect(await fixture.scopedRead(fixture.readEvents)).toEqual([
            {
              action: AUDIT_ACTION.UPDATE,
              resourceId: expenseId,
              userId: fixture.userId,
            },
          ]);
        },
      );
    }, 30_000);

    // timeout: Two PostgreSQL sessions race for the last place through a lock barrier.
    test("the last free expense of a matter goes to one of two requests", async () => {
      setSystemTime(NOW);
      try {
        await withBillingWorkflow(
          databaseUrl,
          "expenses",
          async (fixture, contextFor) => {
            const { db, organizationId, workspaceId, userId } = fixture;
            const ownContext = contextFor("expenses", "own");
            const matterId = createSafeId<"entity">();
            await db.insert(entities).values({
              id: matterId,
              workspaceId,
              kind: "document",
              name: "Lease",
            });
            await db.execute(sql`
              INSERT INTO ${expenses}
                (id, organization_id, workspace_id, user_id, matter_id,
                 date_incurred, amount, currency, category, description)
              SELECT gen_random_uuid(), ${organizationId}, ${workspaceId},
                ${userId}, ${matterId}, ${WORKED_ON}, 100, 'USD', 'filing_fee',
                'Copies'
              FROM generate_series(1, ${LIMITS.expensesPerWorkspace - 1}::integer)
            `);
            const record = async (
              context: BillingWorkflow["context"],
              description: string,
              hold: (audit: AuditRecorder) => AuditRecorder = (audit) => audit,
            ) => {
              const request = context("PUT", "owner");
              return await createExpense.handler(
                createTestHandlerContext<
                  Parameters<typeof createExpense.handler>[0]
                >({
                  ...request,
                  audit: hold(request.audit),
                  body: v.parse(createExpense.config.body, {
                    matterId,
                    dateIncurred: WORKED_ON,
                    timezoneId: "UTC",
                    amount: 100,
                    currency: "USD",
                    category: "filing_fee",
                    description,
                  }),
                }),
              );
            };

            const answers = await twoAtOnce({
              first: async (hold) =>
                await record(fixture.context, "Courier", hold),
              second: async () => await record(ownContext, "Notary"),
            });

            expect(answers).toEqual({
              first: { id: expect.any(String) },
              second: {
                code: 400,
                response: {
                  message: "Expenses limit reached for this workspace",
                },
              },
            });
            expect(
              await db.$count(expenses, eq(expenses.workspaceId, workspaceId)),
            ).toBe(LIMITS.expensesPerWorkspace);
            expect(await fixture.scopedRead(fixture.readEvents)).toHaveLength(
              1,
            );
          },
        );
      } finally {
        setSystemTime();
      }
    }, 30_000);

    // timeout: Two PostgreSQL sessions race for the last place through a lock barrier.
    test("the last free billing code of a matter goes to one of two requests", async () => {
      await withBillingWorkflow(
        databaseUrl,
        "billing-codes",
        async (fixture, contextFor) => {
          const { db, organizationId, workspaceId } = fixture;
          const ownContext = contextFor("billing-codes", "own");
          await db.insert(billingCodes).values(
            Array.from({ length: LIMITS.billingCodesPerOwner - 1 }, (_, i) => ({
              id: createSafeId<"billingCode">(),
              organizationId,
              workspaceId,
              scope: "matter" as const,
              type: "task" as const,
              code: `T${String(i)}`,
              label: "Review",
            })),
          );
          const add = async (
            context: BillingWorkflow["context"],
            code: string,
            hold: (audit: AuditRecorder) => AuditRecorder = (audit) => audit,
          ) => {
            const request = context("PUT", "owner");
            return await createBillingCode.handler(
              createTestHandlerContext<
                Parameters<typeof createBillingCode.handler>[0]
              >({
                ...request,
                audit: hold(request.audit),
                body: { type: "task", code, label: code },
              }),
            );
          };

          const answers = await twoAtOnce({
            first: async (hold) => await add(fixture.context, "LAST-A", hold),
            second: async () => await add(ownContext, "LAST-B"),
          });

          expect(answers.first).toHaveProperty("id");
          expect(answers.second).toMatchObject({
            code: 400,
            response: { code: "billing_code_limit_reached" },
          });
          expect(
            await db.$count(
              billingCodes,
              eq(billingCodes.workspaceId, workspaceId),
            ),
          ).toBe(LIMITS.billingCodesPerOwner);
          expect(await fixture.scopedRead(fixture.readEvents)).toHaveLength(1);
        },
      );
    }, 30_000);
  });
}
