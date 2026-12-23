import { type ReactNode, useId, useState } from "react";

import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useNow, useTranslations } from "use-intl";
import * as v from "valibot";

import {
  roundToBillingIncrement,
  TIME_ENTRY_BILLABLE_DEFAULT,
  TIME_ENTRY_NARRATIVE_MAX_LENGTH,
} from "@stll/api-contract/billing";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Form } from "@stll/ui/form";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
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
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { schemaFormOptions } from "@/lib/schema";
import { resolvedRateOptions } from "@/lib/workspaces/queries/rates";
import { organizationSettingsOptions } from "@/queries/organization-settings";

type TimerFormProps = {
  timer: TimeTimer | null;
  initialMatter: MatterOption | null;
  onDone: () => void;
};

type TimerSubmitDisabledReasonOptions = {
  isPending: boolean;
  policyFailed: boolean;
  missingRate: boolean;
  rateLoading: boolean;
  rateFailed: boolean;
  t: (
    key:
      | "common.saving"
      | "common.loadFailed"
      | "common.loading"
      | "billing.rates.effectiveRateRequired"
      | "billing.quickEntry.rateReadFailed",
  ) => string;
};

const timerSubmitDisabledReason = ({
  isPending,
  policyFailed,
  missingRate,
  rateLoading,
  rateFailed,
  t,
}: TimerSubmitDisabledReasonOptions) => {
  if (isPending) {
    return t("common.saving");
  }
  if (missingRate) {
    return t("billing.rates.effectiveRateRequired");
  }
  if (rateFailed) {
    return t("billing.quickEntry.rateReadFailed");
  }
  if (rateLoading) {
    return t("common.loading");
  }
  return policyFailed ? t("common.loadFailed") : t("common.loading");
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

const useTimerRateResolution = ({
  timer,
  billable,
  canReadBilling,
  matterId,
  userId,
  timezoneId,
}: {
  timer: TimeTimer | null;
  billable: boolean;
  canReadBilling: boolean;
  matterId: string | null;
  userId: string;
  timezoneId: string;
}) => {
  const shouldResolveRate =
    timer !== null && billable && canReadBilling && matterId !== null;
  const workDate =
    timer !== null
      ? Temporal.Instant.from(timer.startedAt)
          .toZonedDateTimeISO(timezoneId)
          .toPlainDate()
          .toString()
      : Temporal.Now.plainDateISO(timezoneId).toString();
  const rateQuery = useQuery({
    ...resolvedRateOptions({
      workspaceId: matterId ?? "",
      userId,
      date: workDate,
      activityCode: "",
    }),
    enabled: shouldResolveRate,
  });
  const resolvedRate =
    rateQuery.data !== undefined && rateQuery.data.hourlyRate !== null
      ? {
          hourlyRate: rateQuery.data.hourlyRate,
          currency: rateQuery.data.currency,
        }
      : null;
  return {
    rateQuery,
    resolvedRate,
    missingRate: shouldResolveRate && rateQuery.data?.hourlyRate === null,
    rateLoading: shouldResolveRate && rateQuery.isPending,
    rateFailed: shouldResolveRate && rateQuery.isError,
  };
};

export const TimerForm = ({ timer, initialMatter, onDone }: TimerFormProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const user = useAuthenticatedUser();
  const canManageRates = usePermissions({ rate: ["create"] });
  const canReadBilling = usePermissions(BILLING_MATTER_READ_PERMISSION);
  const id = useId();
  const [matter, setMatter] = useState(initialMatter);
  const [billable, setBillable] = useState(TIME_ENTRY_BILLABLE_DEFAULT);
  const mutation = useTimerMutation();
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
  const { rateQuery, resolvedRate, missingRate, rateLoading, rateFailed } =
    useTimerRateResolution({
      timer,
      billable,
      canReadBilling,
      matterId: matter?.id ?? null,
      userId: user.id,
      timezoneId: user.timezoneId,
    });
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
          { onSuccess: onDone },
        );
      },
    }),
  );

  const submitBlocked =
    mutation.isPending ||
    (timer !== null &&
      (!policy.data || missingRate || rateLoading || rateFailed));

  const submission = useBlockingSubmission({
    busy: mutation.isPending,
    validate: () => !submitBlocked,
    onSubmit: async () => await form.handleSubmit(),
  });
  const submitDisabledReason = timerSubmitDisabledReason({
    isPending: mutation.isPending,
    policyFailed: policy.isError,
    missingRate,
    rateLoading,
    rateFailed,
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
            canManageRates={canManageRates}
            formattedElapsed={formattedElapsed}
            id={id}
            matterId={matter?.id ?? null}
            missingRate={missingRate}
            rateFeedback={
              billable ? (
                <QueryViewFeedback view={queryView(rateQuery)} />
              ) : null
            }
            resolvedRate={resolvedRate}
            roundedMinutes={roundedMinutes}
            onBillableChange={setBillable}
            onRetryRate={() =>
              detached(rateQuery.refetch(), "timer-form.retry-rate")
            }
          />
        )}
        <TimerError error={mutation.error} />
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
      </BlockingFields>
    </Form>
  );
};

type TimerConfirmSummaryProps = {
  id: string;
  formattedElapsed: string;
  roundedMinutes: number;
  billable: boolean;
  matterId: string | null;
  canManageRates: boolean;
  missingRate: boolean;
  resolvedRate: { hourlyRate: number; currency: string } | null;
  rateFeedback: ReactNode;
  onBillableChange: (billable: boolean) => void;
  onRetryRate: () => void;
};

const TimerConfirmSummary = ({
  id,
  formattedElapsed,
  roundedMinutes,
  billable,
  matterId,
  canManageRates,
  missingRate,
  resolvedRate,
  rateFeedback,
  onBillableChange,
  onRetryRate,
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
          checked={billable}
          id={`${id}-billable`}
          onCheckedChange={onBillableChange}
        />
        <Label htmlFor={`${id}-billable`}>{t("billing.billable")}</Label>
      </div>
      {missingRate && matterId !== null && (
        <div className="flex flex-col gap-2" role="alert">
          <p className="text-destructive">
            {t("billing.rates.effectiveRateRequired")}
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Button
              onClick={() => onBillableChange(false)}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("billing.rates.logNonBillable")}
            </Button>
            <Button
              onClick={onRetryRate}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("common.retry")}
            </Button>
            {canManageRates && (
              <Button
                render={
                  <Link
                    params={{ workspaceId: matterId }}
                    search={{ rates: "manage" }}
                    to="/workspaces/$workspaceId/timesheets"
                  />
                }
                size="sm"
                variant="outline"
              >
                {t("billing.rates.addRate")}
              </Button>
            )}
          </div>
        </div>
      )}
      {rateFeedback}
    </div>
  );
};
