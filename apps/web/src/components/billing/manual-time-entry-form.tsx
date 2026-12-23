import {
  type ReactNode,
  type Ref,
  useId,
  useImperativeHandle,
  useState,
} from "react";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Form } from "@stll/ui/form";
import { Label } from "@stll/ui/label";

import { DurationInput } from "@/components/billing/duration-input";
import { TimeEntryNarrativeField } from "@/components/billing/time-entry-narrative-field";
import { isTimeEntryRateRequired } from "@/components/billing/time-entry-rate-error.logic";
import { useTimeEntryDates } from "@/components/billing/use-time-entry-dates";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_FORMAT } from "@/lib/relative-time";
import { resolvedRateOptions } from "@/lib/workspaces/queries/rates";

export type ManualTimeEntryValues = {
  dateWorked: string;
  durationMinutes: number;
  narrative: string;
  narrativeLanguage: string | null;
  billable: boolean;
};

type ManualTimeEntryFormProps = {
  defaultValues: ManualTimeEntryValues;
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

type TimeEntryRateOptions = {
  workspaceId: string;
  userId: string;
  activityCode: string | null | undefined;
  date: string;
  billable: boolean;
};

const useTimeEntryRate = ({
  workspaceId,
  userId,
  activityCode,
  date,
  billable,
}: TimeEntryRateOptions) => {
  const [rateRefusal, setRateRefusal] = useState<{
    workspaceId: string;
    userId: string;
    date: string;
    activityCode: string | null;
    dataUpdatedAt: number;
  } | null>(null);
  const rateQuery = useQuery({
    ...resolvedRateOptions({
      workspaceId,
      userId,
      date,
      activityCode: activityCode ?? "",
    }),
    enabled: billable && date.length > 0,
  });
  const missingRate =
    billable &&
    (rateQuery.data?.hourlyRate === null ||
      (rateRefusal?.workspaceId === workspaceId &&
        rateRefusal.userId === userId &&
        rateRefusal.date === date &&
        rateRefusal.activityCode === (activityCode ?? null) &&
        rateRefusal.dataUpdatedAt >= rateQuery.dataUpdatedAt));
  const rateReady = !billable || (rateQuery.isSuccess && !missingRate);

  const recordRefusal = () =>
    setRateRefusal({
      workspaceId,
      userId,
      date,
      activityCode: activityCode ?? null,
      dataUpdatedAt: rateQuery.dataUpdatedAt,
    });
  return { rateQuery, missingRate, rateReady, recordRefusal };
};

type TimeEntrySaveDisabledReasonOptions = {
  pending: boolean;
  rateReady: boolean;
  rateReadFailed: boolean;
  missingRate: boolean;
  dateRefusal: string | null;
  durationMinutes: number;
  tCommon: (key: "saving" | "loading") => string;
  tBilling: (
    key:
      | "quickEntry.rateReadFailed"
      | "rates.effectiveRateRequired"
      | "quickEntry.positiveDurationRequired"
      | "quickEntry.narrativeRequired",
  ) => string;
};

const timeEntrySaveDisabledReason = ({
  pending,
  rateReady,
  rateReadFailed,
  missingRate,
  dateRefusal,
  durationMinutes,
  tCommon,
  tBilling,
}: TimeEntrySaveDisabledReasonOptions) => {
  if (pending) {
    return tCommon("saving");
  }
  if (!rateReady) {
    if (rateReadFailed) {
      return tBilling("quickEntry.rateReadFailed");
    }
    return missingRate
      ? tBilling("rates.effectiveRateRequired")
      : tCommon("loading");
  }
  if (dateRefusal !== null) {
    return dateRefusal;
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
    return tBilling("quickEntry.positiveDurationRequired");
  }
  return tBilling("quickEntry.narrativeRequired");
};

export const ManualTimeEntryForm = ({
  defaultValues,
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
  const format = useFormatter();
  const dates = useTimeEntryDates();
  const [dateWorked, setDateWorked] = useState(defaultValues.dateWorked);
  const [durationMinutes, setDurationMinutes] = useState(
    defaultValues.durationMinutes,
  );
  const [narrative, setNarrative] = useState(defaultValues.narrative);
  const [narrativeLanguage, setNarrativeLanguage] = useState(
    defaultValues.narrativeLanguage,
  );
  const [billable, setBillable] = useState(defaultValues.billable);

  const dateRefusal = dates.refusalOf(dateWorked);

  const canManageRates = usePermissions({ rate: ["create"] });
  const { rateQuery, missingRate, rateReady, recordRefusal } = useTimeEntryRate(
    {
      workspaceId,
      userId,
      activityCode,
      date: dateWorked,
      billable,
    },
  );

  const valid =
    rateReady &&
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
    if (isTimeEntryRateRequired(result.error)) {
      recordRefusal();
      return;
    }
    notifyUserError(result.error, tErrors("actionFailed"));
  };
  const submission = useBlockingSubmission({
    busy,
    validate: () => valid,
    onSubmit: submit(onSubmit),
  });
  const { pending } = submission;
  const saveDisabledReason = timeEntrySaveDisabledReason({
    pending,
    rateReady,
    rateReadFailed: rateQuery.isError,
    missingRate,
    dateRefusal,
    durationMinutes,
    tCommon,
    tBilling,
  });

  const dirty =
    dateWorked !== defaultValues.dateWorked ||
    durationMinutes !== defaultValues.durationMinutes ||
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
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label id={`${fieldId}-date-label`} htmlFor={`${fieldId}-date`}>
                {tCommon("date")}
              </Label>
              {dateLocked ? (
                <output
                  aria-labelledby={`${fieldId}-date-label`}
                  className="bg-muted flex min-h-11 items-center rounded-md border px-3 text-sm"
                  id={`${fieldId}-date`}
                >
                  {format.dateTime(
                    Temporal.PlainDate.from(dateWorked).toZonedDateTime({
                      plainTime: Temporal.PlainTime.from("00:00"),
                      timeZone: "UTC",
                    }).epochMilliseconds,
                    { ...MEDIUM_DATE_FORMAT, timeZone: "UTC" },
                  )}
                </output>
              ) : (
                <DatePickerPopover
                  {...submission.picker("dateWorked")}
                  id={`${fieldId}-date`}
                  labelledBy={`${fieldId}-date-label`}
                  maxDate={dates.today}
                  minDate={dates.earliestDate}
                  onChange={(value) => setDateWorked(value ?? "")}
                  value={dateWorked}
                />
              )}
              {dateRefusal !== null && (
                <p className="text-destructive text-xs" role="alert">
                  {dateRefusal}
                </p>
              )}
              {dateRefusal === null &&
                !dateLocked &&
                dates.limitNote !== null && (
                  <p className="text-muted-foreground text-xs">
                    {dates.limitNote}
                  </p>
                )}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label id={`${fieldId}-duration-label`}>
                {tBilling("duration")}
              </Label>
              <DurationInput
                autoFocus={autofocusDuration}
                id={`${fieldId}-duration`}
                labelledBy={`${fieldId}-duration-label`}
                onChange={setDurationMinutes}
                value={durationMinutes}
              />
            </div>
          </div>

          <TimeEntryNarrativeField
            languagePicker={submission.picker("language")}
            required={narrativeRequired}
            id={`${fieldId}-narrative`}
            onChange={setNarrative}
            onLanguageChange={setNarrativeLanguage}
            narrativeLanguage={narrativeLanguage}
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
          {billable && <QueryViewFeedback view={queryView(rateQuery)} />}
          {missingRate && (
            <div
              className="flex flex-col gap-2"
              role="alert"
              id={`${fieldId}-rate-error`}
            >
              <p className="text-destructive text-sm">
                {tBilling("rates.effectiveRateRequired")}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setBillable(false)}
                >
                  {tBilling("rates.logNonBillable")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() =>
                    detached(
                      rateQuery.refetch(),
                      "manual-time-entry-form.retry-rate",
                    )
                  }
                >
                  {tCommon("retry")}
                </Button>
                {canManageRates && (
                  <Button
                    variant="outline"
                    render={
                      <Link
                        to="/workspaces/$workspaceId/timesheets"
                        params={{ workspaceId }}
                        search={{ rates: "manage" }}
                      />
                    }
                  >
                    {tBilling("rates.addRate")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>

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
