import { type ReactNode, useId, useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useNow, useTranslations } from "use-intl";
import * as v from "valibot";

import {
  roundToBillingIncrement,
  TIME_ENTRY_BILLABLE_DEFAULT,
  TIME_ENTRY_NARRATIVE_MAX_LENGTH,
} from "@stll/api-contract/billing";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Form } from "@stll/ui/form";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MissingRateNotice,
  useTimeRateSave,
} from "@/components/billing/missing-rate-notice";
import {
  useMissingRateMessage,
  useTimeEntryRate,
} from "@/components/billing/use-time-entry-rate";
import type {
  TimeEntryRateStatus,
  TimeEntrySaveFailure,
} from "@/components/billing/use-time-entry-rate";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  MatterCombobox,
  type MatterOption,
} from "@/components/workspaces/matter-combobox";
import { useTimerMutation } from "@/features/time-timers/mutations";
import { TimerError } from "@/features/time-timers/timer-error";
import {
  elapsedTimerSeconds,
  formatTimerSeconds,
  type TimeTimer,
} from "@/features/time-timers/timer.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { schemaFormOptions } from "@/lib/schema";
import { organizationSettingsOptions } from "@/queries/organization-settings";

type TimerFormProps = {
  timer: TimeTimer | null;
  initialMatter: MatterOption | null;
  onDone: () => void;
};

type TimerSubmitDisabledReasonOptions = {
  isPending: boolean;
  policyFailed: boolean;
  rateStatus: TimeEntryRateStatus;
  missingRateMessage: string;
  t: (
    key:
      | "common.saving"
      | "common.loadFailed"
      | "common.loading"
      | "billing.quickEntry.rateReadFailed",
  ) => string;
};

const timerSubmitDisabledReason = ({
  isPending,
  policyFailed,
  rateStatus,
  missingRateMessage,
  t,
}: TimerSubmitDisabledReasonOptions) => {
  if (isPending) {
    return t("common.saving");
  }
  switch (rateStatus) {
    case "missing":
      return missingRateMessage;
    case "failed":
      return t("billing.quickEntry.rateReadFailed");
    case "loading":
      return t("common.loading");
    case "ready":
      return policyFailed ? t("common.loadFailed") : t("common.loading");
    default:
      rateStatus satisfies never;
      return panic("Unhandled time entry rate status");
  }
};

const roundBilledMinutes = (
  elapsedSeconds: number,
  roundingUnitMinutes: number,
): number => {
  // Matches `apps/api/src/handlers/time-timers/finalize.ts` (`Math.round` +
  // `roundToBillingIncrement`) so the preview matches the saved entry.
  const workedMinutes = Math.max(1, Math.round(elapsedSeconds / 60));
  return roundToBillingIncrement(workedMinutes, roundingUnitMinutes);
};

/** The work date a timer's entry gets: the day it was started. */
const timerWorkDate = (timer: TimeTimer | null, timezoneId: string) =>
  timer === null
    ? Temporal.Now.plainDateISO(timezoneId).toString()
    : Temporal.Instant.from(timer.startedAt)
        .toZonedDateTimeISO(timezoneId)
        .toPlainDate()
        .toString();

const canCompleteTimer = ({
  hasTimer,
  hasPolicy,
  pending,
  matterId,
  values,
  requiresNarrative,
}: {
  hasTimer: boolean;
  hasPolicy: boolean;
  pending: boolean;
  matterId: string | undefined;
  values: { matterId: string; description: string };
  requiresNarrative: boolean;
}) =>
  hasTimer &&
  hasPolicy &&
  !pending &&
  matterId === values.matterId &&
  (!requiresNarrative || values.description.trim().length > 0) &&
  values.description.length <= TIME_ENTRY_NARRATIVE_MAX_LENGTH;

export const TimerForm = ({ timer, initialMatter, onDone }: TimerFormProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const user = useAuthenticatedUser();
  const id = useId();
  const [matter, setMatter] = useState(initialMatter);
  const [billable, setBillable] = useState(TIME_ENTRY_BILLABLE_DEFAULT);
  const mutation = useTimerMutation();
  const [failure, setFailure] = useState<TimeEntrySaveFailure<Error> | null>(
    null,
  );
  const [prepared, setPrepared] = useState<{
    matterId: string;
    description: string;
  } | null>(null);
  const now = useNow(
    timer?.state === "running" ? { updateInterval: 1000 } : {},
  ).getTime();
  const policy = useQuery(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
  );
  const rate = useTimeEntryRate({
    workspaceId: matter?.id ?? null,
    userId: user.id,
    activityCode: null,
    date: timerWorkDate(timer, user.timezoneId),
    // A timer is priced once it becomes an entry.
    billable: timer !== null && billable,
  });
  const missingRateMessage = useMissingRateMessage();
  const requiresNarrative =
    timer !== null && policy.data?.timeNarrativeRequired === true;

  const form = useForm(
    schemaFormOptions({
      defaultValues: {
        description: timer?.description ?? "",
        matterId: initialMatter?.id ?? "",
      },
      schema: v.object({
        description: v.pipe(
          v.string(),
          v.maxLength(TIME_ENTRY_NARRATIVE_MAX_LENGTH),
          v.check(
            (value) => !requiresNarrative || value.trim().length > 0,
            t("billing.globalTimer.narrativeRequired"),
          ),
        ),
        matterId: v.pipe(
          v.string(),
          v.check(
            (value) => timer === null || value.length > 0,
            t("billing.matterRequired"),
          ),
        ),
      }),
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        setFailure(null);
        await mutation.mutateAsync(
          timer === null
            ? {
                type: "start",
                matterId: value.matterId || null,
                description: value.description,
              }
            : {
                type: "confirm",
                id: timer.id,
                billable,
                preparation:
                  prepared?.matterId === value.matterId &&
                  prepared.description === value.description
                    ? { type: "prepared" }
                    : {
                        type: "update",
                        matterId: value.matterId,
                        description: value.description,
                        onPrepared: () => setPrepared(value),
                      },
              },
          {
            onSuccess: onDone,
            onError: (error) => setFailure(rate.saveFailure(error)),
          },
        );
      },
    }),
  );

  const submitBlocked =
    mutation.isPending ||
    (timer !== null && (!policy.data || rate.status !== "ready"));

  const values = useSelector(form.store, (state) => state.values);
  const complete = canCompleteTimer({
    hasTimer: timer !== null,
    hasPolicy: !!policy.data,
    pending: mutation.isPending,
    matterId: matter?.id,
    values,
    requiresNarrative,
  });
  const submission = useBlockingSubmission({
    busy: mutation.isPending,
    validate: () => (rate.status === "missing" ? complete : !submitBlocked),
    onSubmit: async () => {
      if (!submitBlocked) {
        await form.handleSubmit();
      }
    },
  });
  const timeRate = useTimeRateSave({
    rate,
    entryKey: JSON.stringify([timer?.id, user.timezoneId, values]),
    complete,
    saveTime: async () => await form.handleSubmit(),
  });
  const submitDisabledReason = timerSubmitDisabledReason({
    isPending: mutation.isPending,
    policyFailed: policy.isError,
    rateStatus: rate.status,
    missingRateMessage,
    t,
  });

  const elapsedSeconds = timer === null ? 0 : elapsedTimerSeconds(timer, now);
  const roundedMinutes =
    timer === null
      ? 0
      : roundBilledMinutes(
          elapsedSeconds,
          policy.data?.timeMinimumUnitMinutes ?? 1,
        );
  const formattedElapsed = formatTimerSeconds({
    seconds: elapsedSeconds,
    formatNumber: (value) =>
      format.number(value, { minimumIntegerDigits: 2, useGrouping: false }),
  });

  return (
    <Form
      density="snug"
      aria-busy={submission.pending}
      onSubmit={submission.submit}
    >
      <BlockingFields pending={submission.pending}>
        <form.Field name="matterId">
          {(field) => (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-matter`}>{t("common.matter")}</Label>
              <MatterCombobox
                popup={submission.picker(field.name)}
                activeOrganizationId={user.activeOrganizationId}
                userId={user.id}
                id={`${id}-matter`}
                value={matter}
                onChange={(value) => {
                  setMatter(value);
                  field.handleChange(value?.id ?? "");
                }}
              />
              {field.state.meta.errors.map(
                (error) =>
                  error && (
                    <p
                      className="text-destructive text-sm"
                      key={error.message}
                      role="alert"
                    >
                      {error.message}
                    </p>
                  ),
              )}
            </div>
          )}
        </form.Field>
        <form.Field name="description">
          {(field) => (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-description`}>
                {t("billing.narrative")}
              </Label>
              <Textarea
                id={`${id}-description`}
                maxLength={TIME_ENTRY_NARRATIVE_MAX_LENGTH}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
                required={requiresNarrative}
              />
              {field.state.meta.errors.map(
                (error) =>
                  error && (
                    <p
                      className="text-destructive text-sm"
                      key={error.message}
                      role="alert"
                    >
                      {error.message}
                    </p>
                  ),
              )}
            </div>
          )}
        </form.Field>
        {timer !== null && (
          <TimerConfirmSummary
            billable={billable}
            formattedElapsed={formattedElapsed}
            id={id}
            missingRate={rate.status === "missing"}
            rateFeedback={
              rate.view === null ? null : <QueryViewFeedback view={rate.view} />
            }
            resolvedRate={rate.resolvedRate}
            roundedMinutes={roundedMinutes}
            onBillableChange={setBillable}
          />
        )}
        {timeRate.message}
        {failure?.type === "error" && <TimerError error={failure.error} />}
        {timer !== null && policy.error !== null && (
          <div className="flex items-center gap-2">
            <p className="text-destructive text-sm" role="alert">
              {policy.error.message}
            </p>
            <Button
              onClick={() =>
                detached(policy.refetch(), "timer-form.retry-policy")
              }
              type="button"
              variant="ghost"
            >
              {t("common.retry")}
            </Button>
          </div>
        )}
        {rate.status === "missing" ? (
          <MissingRateNotice
            id={`${id}-rate-error`}
            rate={rate}
            picker={submission.picker}
            action={submission.action}
            write={timeRate.write}
            complete={complete}
            reason={submitDisabledReason}
            onLogNonBillable={() => setBillable(false)}
            onCancel={onDone}
          />
        ) : (
          <div className="flex justify-end gap-2">
            <Button
              disabled={mutation.isPending}
              disabledReason={t("common.saving")}
              onClick={onDone}
              type="button"
              variant="ghost"
            >
              {t("common.cancel")}
            </Button>
            <Button
              disabled={submitBlocked}
              disabledReason={submitDisabledReason}
              type="submit"
            >
              {t(
                timer === null
                  ? "billing.startTimer"
                  : "billing.globalTimer.confirm",
              )}
            </Button>
          </div>
        )}
      </BlockingFields>
    </Form>
  );
};

type TimerConfirmSummaryProps = {
  id: string;
  formattedElapsed: string;
  roundedMinutes: number;
  billable: boolean;
  missingRate: boolean;
  resolvedRate: { hourlyRate: number; currency: string } | null;
  rateFeedback: ReactNode;
  onBillableChange: (billable: boolean) => void;
};

const TimerConfirmSummary = ({
  id,
  formattedElapsed,
  roundedMinutes,
  billable,
  missingRate,
  resolvedRate,
  rateFeedback,
  onBillableChange,
}: TimerConfirmSummaryProps) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <div className="border-border bg-muted/40 flex flex-col gap-2 rounded-md border p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2 tabular-nums">
        <span className="text-muted-foreground">
          {t("billing.globalTimer.durationSummary", {
            elapsed: formattedElapsed,
            billedMinutes: format.number(roundedMinutes),
          })}
        </span>
        {billable && resolvedRate !== null && (
          <span className="font-medium">
            {formatCurrencyAmount(
              resolvedRate.hourlyRate,
              resolvedRate.currency,
            )}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Checkbox
          aria-describedby={missingRate ? `${id}-rate-error` : undefined}
          aria-invalid={missingRate}
          checked={billable}
          id={`${id}-billable`}
          onCheckedChange={onBillableChange}
        />
        <Label htmlFor={`${id}-billable`}>{t("billing.billable")}</Label>
      </div>
      {rateFeedback}
    </div>
  );
};
