import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { EXPENSE_MARKUP_PERCENT_MAX } from "@stll/api-contract/billing";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";
import { toMajorUnits, tryToMinorUnits } from "@stll/money";

import { expenseCategorySchema } from "@/api/db/billing-validators";
import { resultTx } from "@/api/db/safe-db";
import { BILLING_STATUS, expenses, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { expenseRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  canApproveExpenses,
  expenseUpdateRefusal,
} from "@/api/lib/billing/expense-authorization";
import type { SafeId } from "@/api/lib/branded-types";
import {
  minorUnitAmountSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { lockMatterAccessWorkspaceRows } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import {
  assertUnchangedSince,
  optionalExpectedUpdatedAtSchema,
} from "@/api/lib/optimistic-concurrency";
import { pickDefined } from "@/api/lib/pick-defined";

const updateExpenseBodySchema = v.object({
  id: resourceIdSchema("expense"),
  expectedUpdatedAt: optionalExpectedUpdatedAtSchema,
  dateIncurred: v.optional(apiDateSchema),
  amount: v.optional(minorUnitAmountSchema(1)),
  currency: v.optional(currencyCodeSchema),
  category: v.optional(expenseCategorySchema),
  description: v.optional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(10_000)),
  ),
  invoiceDescription: v.optional(
    v.nullable(v.pipe(v.string(), v.maxLength(10_000))),
  ),
  billable: v.optional(v.boolean()),
  markup: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(EXPENSE_MARKUP_PERCENT_MAX),
    ),
  ),
  matterId: v.optional(resourceIdSchema("entity")),
  status: v.optional(
    v.union([
      v.literal(BILLING_STATUS.DRAFT),
      v.literal(BILLING_STATUS.APPROVED),
    ]),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Change a draft or approved expense in a matter: its date, amount, " +
    "currency, category, description, invoice description, billable flag, " +
    "markup, work item, or status (draft or approved). Approving an expense " +
    "or returning it to draft needs expense approval access or being the " +
    "matter lead; changing any other detail of an approved expense needs " +
    "expense approval access. Send the updatedAt you read as " +
    "expectedUpdatedAt to refuse the change when the expense was changed " +
    "meanwhile. A billed or written-off expense is refused; use " +
    "expenses.delete to write off an unbilled one.",
  permissions: { expense: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: expenseRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  body: updateExpenseBodySchema,
} satisfies WorkspaceHandlerConfig;

type HoldMatterLeadOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/** The matter's lead, who stays its lead until `tx` ends. */
const holdMatterLead = async ({
  tx,
  organizationId,
  workspaceId,
}: HoldMatterLeadOptions): Promise<string | null> => {
  const held = await lockMatterAccessWorkspaceRows({
    tx,
    organizationId,
    workspaceIds: [workspaceId],
    mode: "share",
  });
  if (held.length === 0) {
    return null;
  }
  const [matter] = await tx
    .select({ leadUserId: workspaces.leadUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return matter?.leadUserId ?? null;
};

const updateExpense = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    memberRole,
    session,
    user,
    body,
    recordAuditEvent,
  }) {
    const { id: _id, expectedUpdatedAt, status, ...fields } = body;
    const editsFields = Object.values(fields).some(
      (value) => value !== undefined,
    );
    const result = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // Invoice writers lock the matter row before its expenses, so take it
        // first here too.
        const matterLeadUserId =
          status === undefined || canApproveExpenses(memberRole)
            ? null
            : await holdMatterLead({
                tx,
                organizationId: session.activeOrganizationId,
                workspaceId,
              });

        const [existing] = await tx
          .select()
          .from(expenses)
          .where(
            and(
              eq(expenses.id, body.id),
              eq(expenses.workspaceId, workspaceId),
            ),
          )
          .limit(1)
          .for("update");

        if (!existing) {
          return Result.err(
            new HandlerError({ status: 404, message: "Expense not found" }),
          );
        }

        if (
          existing.status === BILLING_STATUS.BILLED ||
          existing.status === BILLING_STATUS.WRITTEN_OFF
        ) {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Cannot edit a billed or written-off expense",
            }),
          );
        }

        const refusal = expenseUpdateRefusal({
          memberRole,
          currentUserId: user.id,
          from: existing.status,
          to: status ?? existing.status,
          editsFields,
          matterLeadUserId,
        });
        if (refusal) {
          return Result.err(refusal);
        }

        // A repeated approval or return already holds: no second audit event.
        if (!editsFields && status === existing.status) {
          return Result.ok({ id: body.id });
        }

        const conflict = assertUnchangedSince({
          storedUpdatedAt: existing.updatedAt,
          expectedUpdatedAt,
          resource: "Expense",
        });
        if (conflict) {
          return Result.err(conflict);
        }

        if (body.matterId !== undefined) {
          const matter = await tx.query.entities.findFirst({
            where: {
              id: { eq: body.matterId },
              workspaceId: { eq: workspaceId },
            },
            columns: { id: true },
          });

          if (!matter) {
            return Result.err(
              new HandlerError({
                status: 400,
                message: "Matter not found in this workspace",
              }),
            );
          }
        }

        // The stored integer means nothing without its currency: 1250 is 12.50 USD
        // and 1250 JPY. A currency change that leaves the amount alone would
        // therefore silently restate the expense's value, so restate it here
        // instead, in the transaction that changes the code. An amount sent
        // alongside the currency is already in the new currency's units and wins
        // as given.
        // The currency this update restates the amount INTO, or null when it does
        // not restate: an amount sent alongside the currency is already in the new
        // currency's units and wins as given.
        const restatementCurrency =
          body.amount === undefined &&
          body.currency !== undefined &&
          body.currency !== existing.currency
            ? body.currency
            : null;
        const restatedAmount =
          restatementCurrency === null
            ? null
            : tryToMinorUnits({
                amount: toMajorUnits({
                  amountCents: existing.amount,
                  currency: existing.currency,
                }),
                currency: restatementCurrency,
              });

        // Both ends of the new currency's range, refused before anything is
        // written. Too small: a zero would break `expenses_amount_positive_check`.
        // Too large: `tryToMinorUnits` declines a scaled value past the safe
        // integer range, where the stored amount stops being the one it names --
        // three decimals from none multiplies by a thousand, so an amount well
        // inside the old currency's range can leave it.
        if (
          restatementCurrency !== null &&
          (restatedAmount === null || restatedAmount < 1)
        ) {
          return Result.err(
            new HandlerError({
              status: 400,
              message:
                "This expense cannot be restated in the new currency; " +
                "send the amount in that currency instead",
            }),
          );
        }

        const updates = {
          ...pickDefined(body, [
            "dateIncurred",
            "currency",
            "category",
            "description",
            "invoiceDescription",
            "billable",
            "markup",
            "matterId",
            "status",
          ]),
          ...(restatedAmount === null ? {} : { amount: restatedAmount }),
          ...(body.amount !== undefined ? { amount: cents(body.amount) } : {}),
        };
        if (Object.keys(updates).length === 0) {
          return Result.ok({ id: body.id });
        }

        const [updated] = await tx
          .update(expenses)
          .set(updates)
          .where(
            and(
              eq(expenses.id, body.id),
              eq(expenses.workspaceId, workspaceId),
            ),
          )
          .returning({ id: expenses.id });
        if (updated === undefined) {
          return panic("An expense locked for update is gone");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.EXPENSE,
          resourceId: body.id,
          changes: buildExpenseDiff(existing, updates),
        });
        return Result.ok({ id: body.id });
      }),
    );
    return Result.ok(result);
  },
);

const buildExpenseDiff = (
  before: Record<string, unknown>,
  updates: Record<string, unknown>,
): Record<string, { old: unknown; new: unknown }> =>
  Object.fromEntries(
    Object.entries(updates)
      .filter(([key]) => key !== "updatedAt")
      .map(
        ([key, value]) =>
          [key, { old: before[key] ?? null, new: value }] as const,
      ),
  );

export default updateExpense;
