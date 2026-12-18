import { Suspense, useId, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Label } from "@stll/ui/label";
import { stellaToast } from "@stll/ui/toast";

import { ExpenseForm } from "@/components/billing/expense-form";
import type { ExpenseFormValues } from "@/components/billing/expense-form";
import { ManualTimeEntryForm } from "@/components/billing/manual-time-entry-form";
import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";
import { isTimeEntryRateRequired } from "@/components/billing/time-entry-rate-error.logic";
import { QuickEntryRefusal } from "@/components/quick-entry-refusal";
import { emptyQuickEntryValues } from "@/components/quick-entry.logic";
import { useQuickEntryMatter } from "@/components/use-quick-entry-matter";
import { MatterCombobox } from "@/components/workspaces/matter-combobox";
import type { MatterOption } from "@/components/workspaces/matter-combobox";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { localISODate } from "@/lib/local-iso-date";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import { useCreateExpense } from "@/lib/workspaces/mutations/expenses";
import { useCreateTimeEntry } from "@/lib/workspaces/mutations/time-entries";
import { myTimeEntriesKeys } from "@/lib/workspaces/queries/my-time-entries";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";
import { useQuickEntryStore } from "@/lib/workspaces/quick-entry-store";

type EntryStep =
  | { type: "time"; defaults: ManualTimeEntryValues; revision: number }
  | { type: "expense"; matter: MatterOption; date: string };
type SaveAction = "close" | "new" | "expense";

const QuickEntryDialog = () => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const closeDialog = useQuickEntryStore((state) => state.closeDialog);
  const finishClosing = useQuickEntryStore((state) => state.finishClosing);
  const returnFocus = useQuickEntryStore((state) => state.returnFocus);
  const isOpen = useQuickEntryStore((state) => state.dialog.status === "open");
  const canCreateExpense = usePermissions({ expense: ["create"] });
  const navigate = useNavigate();
  const client = useQueryClient();
  const { data: settings, error: settingsError } = useQuery(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
  );
  const createTime = useCreateTimeEntry();
  const createExpense = useCreateExpense();
  const submitOnce = useSingleFlight();
  const matterId = useId();
  const [error, setError] = useState<unknown>(null);
  const selection = useQuickEntryMatter(() => setError(null));
  const { matter } = selection;
  const [matterBaseline, setMatterBaseline] = useState<MatterOption | null>(
    null,
  );
  const [step, setStep] = useState<EntryStep>({
    type: "time",
    defaults: emptyQuickEntryValues(localISODate()),
    revision: 0,
  });
  const pending = createTime.isPending || createExpense.isPending;

  const saveTime = async (
    values: ManualTimeEntryValues,
    action: SaveAction,
  ) => {
    if (matter === null || step.type !== "time") {
      return undefined;
    }
    setError(null);
    const result = await Result.tryPromise(async () =>
      createTime.mutateAsync({
        ...values,
        workspaceId: matter.id,
        timezoneId: user.timezoneId,
      }),
    );
    if (Result.isError(result)) {
      if (isTimeEntryRateRequired(result.error)) {
        return Result.err(result.error);
      }
      setError(result.error);
      return undefined;
    }
    detached(
      Promise.all([
        client.invalidateQueries({ queryKey: timeEntriesKeys.all(matter.id) }),
        client.invalidateQueries({
          queryKey: myTimeEntriesKeys.all(user.activeOrganizationId),
        }),
      ]),
      "quick-entry.invalidate-time",
    );
    stellaToast.add({
      type: "success",
      title: t("billing.quickEntry.entrySaved"),
      action: {
        label: t("billing.quickEntry.viewDay"),
        onClick: () =>
          detached(
            navigate({ to: "/time", search: { date: values.dateWorked } }),
            "quick-entry.open-day",
          ),
      },
    });
    switch (action) {
      case "close":
        closeDialog();
        return undefined;
      case "new":
        setMatterBaseline(matter);
        setStep({
          type: "time",
          defaults: emptyQuickEntryValues(values.dateWorked),
          revision: step.revision + 1,
        });
        return undefined;
      case "expense":
        setMatterBaseline(matter);
        setStep({ type: "expense", matter, date: values.dateWorked });
        return undefined;
      default: {
        action satisfies never;
        return panic(`Unhandled save action: ${String(action)}`);
      }
    }
  };

  const saveAndClose = async (values: ManualTimeEntryValues) =>
    await submitOnce.run(async () => await saveTime(values, "close"));
  const saveAndNew = async (values: ManualTimeEntryValues) =>
    await submitOnce.run(async () => await saveTime(values, "new"));
  const saveAndAddExpense = async (values: ManualTimeEntryValues) =>
    await submitOnce.run(async () => await saveTime(values, "expense"));

  const createExpenseOnce = async (values: ExpenseFormValues) => {
    if (step.type !== "expense") {
      return;
    }
    setError(null);
    const result = await Result.tryPromise(async () =>
      createExpense.mutateAsync({
        ...values,
        workspaceId: step.matter.id,
        timezoneId: user.timezoneId,
      }),
    );
    if (Result.isError(result)) {
      setError(result.error);
      return;
    }
    detached(
      client.invalidateQueries({ queryKey: expensesQueryRoot(step.matter.id) }),
      "quick-entry.invalidate-expenses",
    );
    stellaToast.add({
      type: "success",
      title: t("billing.quickEntry.expenseSaved"),
    });
    closeDialog();
  };
  const saveExpense = async (values: ExpenseFormValues) =>
    await submitOnce.run(async () => await createExpenseOnce(values));

  return (
    <Dialog
      onOpenChangeComplete={(open) => {
        if (!open) {
          finishClosing();
        }
      }}
      open={isOpen}
      onOpenChange={(open) => {
        if (!open && !pending) {
          closeDialog();
        }
      }}
    >
      <DialogPopup className="max-w-xl" finalFocus={returnFocus}>
        <DialogFormState
          dirty={matter?.id !== matterBaseline?.id}
          onDiscard={() => selection.discardTo(matterBaseline)}
        />
        <DialogHeader>
          <DialogTitle>
            {t(
              step.type === "time"
                ? "common.logTime"
                : "billing.quickEntry.expenseTitle",
            )}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          {error !== null && <QuickEntryRefusal error={error} />}
          {settingsError !== null && (
            <QuickEntryRefusal error={settingsError} />
          )}
          {step.type === "time" ? (
            <>
              <fieldset disabled={pending} className="flex flex-col gap-1.5">
                <Label htmlFor={matterId}>{t("common.matter")}</Label>
                <MatterCombobox
                  activeOrganizationId={user.activeOrganizationId}
                  userId={user.id}
                  id={matterId}
                  onChange={selection.request}
                  value={matter}
                />
              </fieldset>
              {selection.confirmation && (
                <AlertDialog
                  open
                  onOpenChange={(open) => {
                    if (!open) {
                      selection.cancel();
                    }
                  }}
                >
                  <AlertDialogPopup>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        {t("common.unsavedChanges")}
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        {t("common.unsavedLeaveConfirm")}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogClose render={<Button variant="ghost" />}>
                        {t("common.cancel")}
                      </AlertDialogClose>
                      <Button
                        variant="destructive"
                        onClick={selection.confirmation.discard}
                      >
                        {t("folio.discardChanges")}
                      </Button>
                    </AlertDialogFooter>
                  </AlertDialogPopup>
                </AlertDialog>
              )}
              {settings !== undefined &&
                settings.timeMinimumUnitMinutes > 1 && (
                  <p className="text-muted-foreground text-sm">
                    {t("billing.quickEntry.minimumUnit")}
                  </p>
                )}
              {matter !== null && (
                <ManualTimeEntryForm
                  key={`${matter.id}:${step.revision}`}
                  workspaceId={matter.id}
                  userId={user.id}
                  defaultValues={step.defaults}
                  dirtyRef={selection.dirtyRef}
                  autofocusDuration
                  narrativeRequired={settings?.timeNarrativeRequired ?? false}
                  pending={pending}
                  onCancel={closeDialog}
                  onSubmit={saveAndClose}
                  onSaveAndNew={saveAndNew}
                  {...(canCreateExpense
                    ? {
                        onSaveAndAddExpense: saveAndAddExpense,
                      }
                    : {})}
                />
              )}
            </>
          ) : (
            <Suspense fallback={<p>{t("common.loading")}</p>}>
              <fieldset disabled={pending}>
                <ExpenseForm
                  workspaceId={step.matter.id}
                  defaultValues={{ dateIncurred: step.date }}
                  onSubmit={saveExpense}
                  onCancel={closeDialog}
                />
              </fieldset>
            </Suspense>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};

export default QuickEntryDialog;
