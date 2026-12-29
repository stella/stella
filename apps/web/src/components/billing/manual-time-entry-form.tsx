import {
  type ReactNode,
  type Ref,
  useId,
  useImperativeHandle,
  useState,
} from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { MAX_DAY_MINUTES } from "@stll/ui/duration-field";
import { Form } from "@stll/ui/form";
import { Label } from "@stll/ui/label";

import {
  DateAndDurationRow,
  DurationInput,
} from "@/components/billing/duration-input";
import { isUnreadDuration } from "@/components/billing/manual-time-entry.logic";
import { MissingRateNotice } from "@/components/billing/missing-rate-notice";
import { StoredNow } from "@/components/billing/stored-now";
import { TimeEntryDateField } from "@/components/billing/time-entry-date-field";
import { TimeEntryNarrativeField } from "@/components/billing/time-entry-narrative-field";
import { useStoredTimeEntry } from "@/components/billing/use-stored-time-entry";
import { useTimeEntryDates } from "@/components/billing/use-time-entry-dates";
import type { RecordedDay } from "@/components/billing/use-time-entry-dates";
import {
  useMissingRateMessage,
  useTimeEntryRate,
} from "@/components/billing/use-time-entry-rate";
import type { TimeEntryRateStatus } from "@/components/billing/use-time-entry-rate";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { notifyUserError } from "@/lib/errors/user-toast";

export type ManualTimeEntryValues = {
  dateWorked: string;
  durationMinutes: number;
  narrative: string;
  narrativeLanguage: string | null;
  billable: boolean;
};

type ManualTimeEntryFormProps = {
  /** Where the edited entry is stored now; null for time not yet recorded. */
  recordedDay: RecordedDay | null;
  /** The zone the caller sends with the day picked here. */
  timezoneId: string;
  defaultValues: ManualTimeEntryValues;
  /**
   * What the person had already changed when the entry was read again; it
   * stays in the form, over the new values, and counts as not saved.
   */
  editedValues?: Partial<ManualTimeEntryValues> | undefined;
  /** What someone else changed meanwhile, said where it was edited here too. */
  storedValues?: Partial<ManualTimeEntryValues> | undefined;
  /** Why the entry can no longer be saved; what was typed stays. */
  refusal?: string | undefined;
  /** A matter picker outside the form must guard changes that remount it. */
  dirtyRef?: Ref<boolean>;
  /** The day is fixed by the caller (a suggestion belongs to its day). */
  dateLocked?: boolean;
  autofocusDuration?: boolean;
  narrativeRequired?: boolean;
  pending: boolean;
  workspaceId: string;
  userId: string;
  activityCode?: string | null;
  /** A field above the date, such as the entry's matter. */
  leading?: ReactNode;
  onCancel: () => void;
  onSubmit: (
    values: ManualTimeEntryValues,
  ) => Promise<void | Result<void, unknown>>;
  onSaveAndNew?: (
    values: ManualTimeEntryValues,
  ) => Promise<void | Result<void, unknown>>;
  onSaveAndAddExpense?: (
    values: ManualTimeEntryValues,
  ) => Promise<void | Result<void, unknown>>;
};

type TimeEntrySaveDisabledReasonOptions = {
  pending: boolean;
  rateStatus: TimeEntryRateStatus;
  missingRateMessage: string;
  dateRefusal: string | null;
  durationMinutes: number;
  tCommon: (key: "saving" | "loading") => string;
  tBilling: (
    key:
      | "quickEntry.rateReadFailed"
      | "quickEntry.positiveDurationRequired"
      | "quickEntry.narrativeRequired",
  ) => string;
};

const timeEntrySaveDisabledReason = ({
  pending,
  rateStatus,
  missingRateMessage,
  dateRefusal,
  durationMinutes,
  tCommon,
  tBilling,
}: TimeEntrySaveDisabledReasonOptions) => {
  if (pending) {
    return tCommon("saving");
  }
  switch (rateStatus) {
    case "failed":
      return tBilling("quickEntry.rateReadFailed");
    case "missing":
      return missingRateMessage;
    case "loading":
      return tCommon("loading");
    case "ready":
      break;
    default:
      rateStatus satisfies never;
      return panic("Unhandled time entry rate status");
  }
  if (dateRefusal !== null) {
    return dateRefusal;
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
    return tBilling("quickEntry.positiveDurationRequired");
  }
  return tBilling("quickEntry.narrativeRequired");
};

// A suggested duration is a default too, but only recorded time can
// keep a value over the entry limit.
const recordedDuration = ({
  recordedDay,
  storedValues,
  defaultValues,
}: Pick<
  ManualTimeEntryFormProps,
  "recordedDay" | "storedValues" | "defaultValues"
>) =>
  recordedDay === null
    ? undefined
    : (storedValues?.durationMinutes ?? defaultValues.durationMinutes);

export const ManualTimeEntryForm = ({
  recordedDay,
  timezoneId,
  defaultValues,
  editedValues,
  storedValues,
  refusal,
  dirtyRef,
  dateLocked = false,
  autofocusDuration = false,
  narrativeRequired = true,
  pending: busy,
  workspaceId,
  userId,
  activityCode,
  leading,
  onCancel,
  onSubmit,
  onSaveAndNew,
  onSaveAndAddExpense,
}: ManualTimeEntryFormProps) => {
  const fieldId = useId();
  const tBilling = useTranslations("billing");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("errors");
  const dates = useTimeEntryDates({ timezoneId, recordedDay });
  const initial = { ...defaultValues, ...editedValues };
  const [dateWorked, setDateWorked] = useState(initial.dateWorked);
  const [durationMinutes, setDurationMinutes] = useState(
    initial.durationMinutes,
  );
  const [durationText, setDurationText] = useState<string | null>(null);
  const [narrative, setNarrative] = useState(initial.narrative);
  const [narrativeLanguage, setNarrativeLanguage] = useState(
    initial.narrativeLanguage,
  );
  const [billable, setBillable] = useState(initial.billable);

  const stored = useStoredTimeEntry({
    stored: storedValues,
    edited: editedValues,
    current: {
      dateWorked,
      durationMinutes,
      narrative,
      narrativeLanguage,
      billable,
    },
    take: {
      dateWorked: setDateWorked,
      durationMinutes: (minutes) => {
        setDurationMinutes(minutes);
        setDurationText(null);
      },
      narrative: setNarrative,
      narrativeLanguage: setNarrativeLanguage,
      billable: setBillable,
    },
  });

  const dateRefusal = dates.refusalOf(dateWorked);

  const rate = useTimeEntryRate({
    workspaceId,
    userId,
    activityCode: activityCode ?? null,
    date: dateWorked,
    billable,
  });
  const missingRate = rate.status === "missing";
  const missingRateMessage = useMissingRateMessage();

  const storedMinutes = recordedDuration({
    recordedDay,
    storedValues,
    defaultValues,
  });
  const tooLong =
    durationMinutes > MAX_DAY_MINUTES && durationMinutes !== storedMinutes;
  const valid =
    !tooLong &&
    refusal === undefined &&
    rate.status === "ready" &&
    dateRefusal === null &&
    Number.isInteger(durationMinutes) &&
    durationMinutes > 0 &&
    (!narrativeRequired || narrative.trim().length > 0);

  const submit = (action: ManualTimeEntryFormProps["onSubmit"]) => async () => {
    const result = await action({
      dateWorked,
      durationMinutes,
      narrative: narrative.trim(),
      narrativeLanguage,
      billable,
    });
    if (result === undefined || Result.isOk(result)) {
      return;
    }
    const failure = rate.saveFailure(result.error);
    if (failure.type === "error") {
      notifyUserError(failure.error, tErrors("actionFailed"));
    }
  };
  const submission = useBlockingSubmission({
    busy,
    validate: () => valid,
    onSubmit: submit(onSubmit),
  });
  const { pending } = submission;
  const saveDisabledReason =
    refusal ??
    (tooLong
      ? tBilling("durationField.tooLong")
      : timeEntrySaveDisabledReason({
          pending,
          rateStatus: rate.status,
          missingRateMessage,
          dateRefusal,
          durationMinutes,
          tCommon,
          tBilling,
        }));

  const dirty =
    dateWorked !== defaultValues.dateWorked ||
    durationMinutes !== defaultValues.durationMinutes ||
    isUnreadDuration(durationMinutes, durationText) ||
    narrative !== defaultValues.narrative ||
    narrativeLanguage !== defaultValues.narrativeLanguage ||
    billable !== defaultValues.billable;
  useImperativeHandle(dirtyRef, () => dirty, [dirty]);

  return (
    <Form
      dirty={dirty}
      onDiscard={() => {
        setDateWorked(defaultValues.dateWorked);
        setDurationMinutes(defaultValues.durationMinutes);
        setDurationText(null);
        setNarrative(defaultValues.narrative);
        setNarrativeLanguage(defaultValues.narrativeLanguage);
        setBillable(defaultValues.billable);
      }}
      aria-busy={pending}
      onSubmit={submission.submit}
    >
      <BlockingFields pending={pending}>
        <div className="flex min-w-0 flex-col gap-4">
          {leading}
          <DateAndDurationRow>
            <div className="flex flex-col gap-1.5">
              <TimeEntryDateField
                dates={dates}
                id={`${fieldId}-date`}
                locked={dateLocked || dates.editRefusal !== null}
                onChange={setDateWorked}
                picker={submission.picker("dateWorked")}
                refusal={dateRefusal}
                value={dateWorked}
              />
              <StoredNow change={stored.dateWorked} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${fieldId}-duration`}>
                {tBilling("duration")}
              </Label>
              <DurationInput
                autoFocus={autofocusDuration}
                id={`${fieldId}-duration`}
                onChange={(minutes, text) => {
                  setDurationMinutes(minutes);
                  setDurationText(text);
                }}
                storedMinutes={storedMinutes}
                text={durationText}
                value={durationMinutes}
              />
              <StoredNow change={stored.durationMinutes} />
            </div>
          </DateAndDurationRow>

          <TimeEntryNarrativeField
            languagePicker={submission.picker("language")}
            required={narrativeRequired}
            id={`${fieldId}-narrative`}
            onChange={setNarrative}
            onLanguageChange={setNarrativeLanguage}
            narrativeLanguage={narrativeLanguage}
            storedLanguage={stored.narrativeLanguage}
            storedNarrative={stored.narrative}
            value={narrative}
            workspaceId={workspaceId}
          />

          <div className="flex min-h-11 items-center gap-2">
            <Checkbox
              aria-describedby={
                missingRate ? `${fieldId}-rate-error` : undefined
              }
              aria-invalid={missingRate}
              checked={billable}
              id={`${fieldId}-billable`}
              onCheckedChange={setBillable}
            />
            <Label htmlFor={`${fieldId}-billable`}>
              {tBilling("billable")}
            </Label>
          </div>
          <StoredNow change={stored.billable} />
          {rate.view !== null && <QueryViewFeedback view={rate.view} />}
          {missingRate && (
            <MissingRateNotice
              id={`${fieldId}-rate-error`}
              matterId={workspaceId}
              onLogNonBillable={() => setBillable(false)}
              onRetry={rate.retry}
              size="default"
            />
          )}
        </div>

        {refusal !== undefined && (
          <p className="text-destructive text-sm" role="alert">
            {refusal}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            disabled={pending}
            disabledReason={tCommon("saving")}
            onClick={onCancel}
            type="button"
            variant="ghost"
          >
            {tCommon("cancel")}
          </Button>
          {onSaveAndNew && (
            <Button
              disabled={!valid || pending}
              disabledReason={saveDisabledReason}
              onClick={submission.action(submit(onSaveAndNew))}
              type="button"
              variant="outline"
            >
              {tBilling("quickEntry.saveAndNew")}
            </Button>
          )}
          {onSaveAndAddExpense && (
            <Button
              disabled={!valid || pending}
              disabledReason={saveDisabledReason}
              onClick={submission.action(submit(onSaveAndAddExpense))}
              type="button"
              variant="outline"
            >
              {tBilling("quickEntry.saveAndAddExpense")}
            </Button>
          )}
          <Button
            disabled={!valid || pending}
            disabledReason={saveDisabledReason}
            type="submit"
          >
            {tCommon("save")}
          </Button>
        </div>
      </BlockingFields>
    </Form>
  );
};
