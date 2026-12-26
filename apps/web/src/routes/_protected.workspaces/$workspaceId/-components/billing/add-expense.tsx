import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";

import { ExpenseForm } from "@/components/billing/expense-form";
import type { ExpenseFormValues } from "@/components/billing/expense-form";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useCreateExpense } from "@/lib/workspaces/mutations/expenses";

import { expenseSaveKey } from "./expense-save-key.logic";

type AddExpenseDialogProps = {
  /** The day the form opens on. */
  date: string;
  /** Called with the day the expense was recorded on. */
  onAdded: (date: string) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  workspaceId: string;
};

/** Records an expense on the matter. */
export const AddExpenseDialog = ({
  date,
  onAdded,
  onOpenChange,
  open,
  workspaceId,
}: AddExpenseDialogProps) => {
  const t = useTranslations("billing");
  const saveKey = expenseSaveKey(workspaceId, "new");
  const createExpense = useCreateExpense(saveKey);
  const owner = useAsyncOwner(JSON.stringify([workspaceId, open]));
  const save = useSharedFlight(saveKey);
  const timezoneId = Temporal.Now.timeZoneId();

  // Validation can finish after the dialog has been replaced. Only its
  // current visit may start a write or dismiss the form.
  const submit = async (values: ExpenseFormValues) => {
    if (!owner.isCurrent()) {
      return;
    }
    await save.run(async () => {
      const result = await Result.tryPromise(
        async () =>
          await createExpense.mutateAsync({
            workspaceId,
            ...values,
            timezoneId,
          }),
      );
      if (Result.isOk(result) && owner.isCurrent()) {
        onOpenChange(false);
        onAdded(values.dateIncurred);
      }
    });
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup aria-label={t("expenses.addExpense")} className="max-w-md">
        <div className="p-4">
          <DialogTitle className="mb-4" size="sm">
            {t("expenses.addExpense")}
          </DialogTitle>
          <ExpenseForm
            busy={save.pending}
            defaultValues={{ dateIncurred: date }}
            onCancel={() => onOpenChange(false)}
            onSubmit={submit}
            timezoneId={timezoneId}
            workspaceId={workspaceId}
          />
        </div>
      </DialogPopup>
    </Dialog>
  );
};
