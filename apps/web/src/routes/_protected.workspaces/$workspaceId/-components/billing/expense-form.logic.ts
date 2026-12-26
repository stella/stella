import type { ExpenseFormValues } from "@/components/billing/expense-form";

/**
 * The values the person changed since the form opened. An edit sends only
 * these, so it never writes back a field someone else saved meanwhile.
 */
export const changedExpenseValues = (
  opened: ExpenseFormValues,
  submitted: ExpenseFormValues,
): Partial<ExpenseFormValues> => ({
  ...(submitted.matterId !== opened.matterId && {
    matterId: submitted.matterId,
  }),
  ...(submitted.dateIncurred !== opened.dateIncurred && {
    dateIncurred: submitted.dateIncurred,
  }),
  ...((submitted.money.amount !== opened.money.amount ||
    submitted.money.currency !== opened.money.currency) && {
    money: submitted.money,
  }),
  ...(submitted.category !== opened.category && {
    category: submitted.category,
  }),
  ...(submitted.description !== opened.description && {
    description: submitted.description,
  }),
  ...(submitted.billable !== opened.billable && {
    billable: submitted.billable,
  }),
  ...(submitted.markup !== opened.markup && { markup: submitted.markup }),
});
