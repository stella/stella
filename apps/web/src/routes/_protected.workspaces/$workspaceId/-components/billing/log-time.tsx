import { isPanic, panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "@stll/ui/dialog";

import {
  ManualTimeEntryForm,
  type ManualTimeEntryValues,
} from "@/components/billing/manual-time-entry-form";
import { emptyTimeEntryValues } from "@/components/billing/manual-time-entry.logic";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useCreateTimeEntry } from "@/lib/workspaces/mutations/time-entries";
import { isTimeEntryRateRequired } from "@/lib/workspaces/time-entry-rate-error.logic";

type LogTimeDialogProps = {
  /** The day the form opens on. */
  date: string;
  onOpenChange: (open: boolean) => void;
  /** Called with the day the time was logged on. */
  onLogged: (date: string) => void;
  open: boolean;
  workspaceId: string;
};

/** Logs the member's own time on the matter. */
export const LogTimeDialog = ({
  date,
  onLogged,
  onOpenChange,
  open,
  workspaceId,
}: LogTimeDialogProps) => {
  const t = useTranslations("common");
  const userId = useAuthenticatedUser().id;
  const timezoneId = Temporal.Now.timeZoneId();
  const createEntry = useCreateTimeEntry();
  const submitGuard = useSingleFlight();

  // The write reports its own failure; only a missing rate is answered in the
  // form, which stays open either way.
  const submit = async (values: ManualTimeEntryValues) => {
    const logged = await Result.tryPromise({
      try: async () =>
        await createEntry.mutateAsync({ workspaceId, timezoneId, ...values }),
      catch: (error) => error,
    });
    if (Result.isOk(logged)) {
      onOpenChange(false);
      onLogged(values.dateWorked);
      return undefined;
    }
    if (isTimeEntryRateRequired(logged.error)) {
      return Result.err(logged.error);
    }
    if (isPanic(logged.error)) {
      return panic("The log time dialog could not submit", logged.error);
    }
    return undefined;
  };

  const submitOnce = async (values: ManualTimeEntryValues) =>
    await submitGuard.run(async () => await submit(values));

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="max-w-lg">
        <DialogPanel className="flex flex-col gap-4">
          <DialogTitle>{t("logTime")}</DialogTitle>
          <ManualTimeEntryForm
            activityCode={null}
            defaultValues={emptyTimeEntryValues(date)}
            onCancel={() => onOpenChange(false)}
            onSubmit={submitOnce}
            pending={createEntry.isPending}
            recordedDay={null}
            timezoneId={timezoneId}
            userId={userId}
            workspaceId={workspaceId}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};
