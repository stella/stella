import { useId, useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { Temporal, todayFor } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Form } from "@stll/ui/form";
import { NumberInput } from "@stll/ui/number-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  SettingsPanel,
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  APIError,
  isUnconfirmedWriteError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { schemaFormOptions } from "@/lib/schema";
import { resourceMutation } from "@/lib/workspace-realtime";
import { myTimeEntriesKeys } from "@/lib/workspaces/queries/my-time-entries";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { SettingsSaveBar } from "@/routes/_protected.settings/-components/settings-save-bar";
import { MonthLockPicker } from "@/routes/_protected.settings/organization/-components/organization/month-lock-picker";
import { TimePolicyCardPending } from "@/routes/_protected.settings/organization/-components/organization/time-policy-card.pending";
import {
  TIME_UNIT_OPTIONS,
  type TimePolicy,
  timePolicyErrorKey,
  timePolicyFormSchema,
  timePolicyPatch,
  type TimePolicySettings,
} from "@/routes/_protected.settings/organization/-components/organization/time-policy.logic";

export const TimePolicyCard = () => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const query = useQuery(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
  );
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const error =
    query.error !== null ? (
      <div className="flex items-center gap-2">
        <p className="text-destructive text-sm" role="alert">
          {query.error.message}
        </p>
        <Button
          onClick={() => detached(query.refetch(), "time-policy.retry")}
          variant="ghost"
        >
          {t("common.retry")}
        </Button>
      </div>
    ) : null;
  if (
    !query.data ||
    (APIError.is(query.error) &&
      (query.error.status === 401 || query.error.status === 403))
  ) {
    return error === null ? (
      <TimePolicyCardPending />
    ) : (
      <SettingsSection title={t("settings.organization.timePolicy.title")}>
        <SettingsPanel>{error}</SettingsPanel>
      </SettingsSection>
    );
  }
  return (
    <>
      {error}
      <TimePolicySession
        key={JSON.stringify([user.activeOrganizationId, user.id])}
        settings={query.data}
        updatedAt={query.dataUpdatedAt}
        canEdit={canEdit && query.error === null}
      />
    </>
  );
};

type TimePolicySessionProps = {
  settings: TimePolicySettings;
  canEdit: boolean;
};
const policyKey = (settings: TimePolicySettings) =>
  JSON.stringify({
    timeMinimumUnitMinutes: settings.timeMinimumUnitMinutes,
    timeEditWindowDays: settings.timeEditWindowDays,
    timeLockedThroughMonth: settings.timeLockedThroughMonth,
    timeNarrativeRequired: settings.timeNarrativeRequired,
    timeZone: settings.timeZone,
  } satisfies TimePolicySettings);

export const TimePolicySession = ({
  settings,
  canEdit,
  updatedAt,
}: TimePolicySessionProps & { updatedAt: number }) => {
  // Mutation success precedes the background settings refresh. Bridge only
  // the read that supplied this write until the next server snapshot arrives.
  const [acknowledged, setAcknowledged] = useState<{
    read: string;
    updatedAt: number;
    policy: TimePolicySettings;
  } | null>(null);
  const latest =
    acknowledged?.read === policyKey(settings) &&
    acknowledged.updatedAt === updatedAt
      ? acknowledged.policy
      : settings;
  // A refresh may replace a pristine form. Once edited the draft owns its
  // original policy until acknowledged or explicitly discarded.
  const [base, setBase] = useState<TimePolicySettings | null>(null);
  const original = base ?? latest;
  // A save whose reply was lost can still have applied. Reading back exactly
  // what was submitted settles that draft instead of reporting a conflict.
  const [unconfirmed, setUnconfirmed] = useState<TimePolicySettings | null>(
    null,
  );
  const openBase =
    unconfirmed !== null && policyKey(unconfirmed) === policyKey(latest)
      ? null
      : base;
  if (base !== openBase) {
    setBase(openBase);
    setUnconfirmed(null);
  }
  return (
    <TimePolicyForm
      key={policyKey(original)}
      settings={original}
      canEdit={canEdit}
      conflict={policyKey(original) !== policyKey(latest)}
      onSaved={(value) => {
        setAcknowledged({
          read: policyKey(settings),
          updatedAt,
          policy: { ...value, timeZone: original.timeZone },
        });
        setBase(null);
        setUnconfirmed(null);
      }}
      onUnconfirmed={(value) =>
        setUnconfirmed({ ...value, timeZone: original.timeZone })
      }
      onEdit={() => {
        setBase(original);
        setUnconfirmed(null);
      }}
      release={() => {
        setBase(null);
        setUnconfirmed(null);
      }}
    />
  );
};

type TimePolicyFormProps = TimePolicySessionProps & {
  conflict: boolean;
  onEdit: () => void;
  /** The reply to a save was lost; it may have applied. */
  onUnconfirmed: (value: TimePolicy) => void;
  onSaved: (value: TimePolicy) => void;
  release: () => void;
};

const TimePolicyConflict = ({ onReload }: { onReload: () => void }) => {
  const t = useTranslations();
  return (
    <div className="flex flex-col gap-2">
      <p role="alert">
        {t("errors.apiCodes.versionConflict")}{" "}
        {t("common.reloadDiscardChanges")}
      </p>
      <Button className="self-start" type="button" onClick={onReload}>
        {t("common.reload")}
      </Button>
    </div>
  );
};

const refreshTimeEntries = (
  queryClient: QueryClient,
  organizationId: string,
) => {
  detached(
    Promise.all([
      queryClient.invalidateQueries({ queryKey: timeEntriesKeys.root() }),
      queryClient.invalidateQueries({
        queryKey: myTimeEntriesKeys.all(organizationId),
      }),
    ]),
    "time-policy.invalidate-entries",
  );
};

const PolicyFieldErrors = ({
  errors,
}: {
  errors: readonly ({ message: string } | undefined)[];
}) =>
  errors.map(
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
  );

const TimePolicyForm = ({
  settings,
  canEdit,
  conflict,
  onEdit,
  onUnconfirmed,
  onSaved,
  release,
}: TimePolicyFormProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const id = useId();
  const unitIds = settingsRowIds(`${id}-unit`);
  const windowIds = settingsRowIds(`${id}-window`);
  const monthIds = settingsRowIds(`${id}-month`);
  const narrativeIds = settingsRowIds(`${id}-narrative`);
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  // The server judges a lock month on the organization's day; so do the
  // picker and the form, at one instant.
  const at = Temporal.Now.instant();
  const today = todayFor(settings.timeZone, at);
  const savePolicy = resourceMutation({
    mutation: "updateOrganizationSettings",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (next: TimePolicy) =>
      unwrapApiResponse(
        await api["organization-settings"].post(
          timePolicyPatch({ original: settings, next }),
        ),
      ),
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "TimePolicyForm.mutation.useSettingsMutation",
    },
    mutationFn: savePolicy,
    onError: (error, next) => {
      if (isUnconfirmedWriteError(error)) {
        onUnconfirmed(next);
      }
    },
    saveOrder: SETTINGS_SAVE_ORDER.timePolicy(user.activeOrganizationId),
    successToast: { title: t("common.saved") },
    onSuccess: () => {
      refreshTimeEntries(queryClient, user.activeOrganizationId);
    },
  });
  const form = useForm(
    schemaFormOptions({
      defaultValues: {
        timeMinimumUnitMinutes: settings.timeMinimumUnitMinutes,
        timeEditWindowDays: String(settings.timeEditWindowDays),
        timeLockedThroughMonth:
          settings.timeLockedThroughMonth?.slice(0, 7) ?? "",
        timeNarrativeRequired: settings.timeNarrativeRequired,
      },
      schema: timePolicyFormSchema({
        timeZone: settings.timeZone,
        at,
        messages: {
          minimumUnit: t("settings.organization.timePolicy.invalidMinimumUnit"),
          editWindow: t("settings.organization.timePolicy.invalidEditWindow"),
          lockedMonth: t("settings.organization.timePolicy.invalidLockedMonth"),
        },
      }),
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        if (!canEdit || conflict || mutation.isPending) {
          return;
        }
        if (
          Object.keys(timePolicyPatch({ original: settings, next: value }))
            .length === 0
        ) {
          return;
        }
        await mutation.mutateAsync(value);
        onSaved(value);
      },
    }),
  );
  const dirty = useSelector(form.store, (state) => !state.isDefaultValue);
  const afterChange = () => {
    if (form.state.isDefaultValue) {
      release();
    } else {
      onEdit();
    }
  };
  const submission = useBlockingSubmission({
    busy: mutation.isPending,
    validate: () => canEdit && !conflict,
    onSubmit: async () => await form.handleSubmit(),
  });
  const disabled = !canEdit || submission.pending;
  const errorKey = timePolicyErrorKey(mutation.error);
  return (
    <Form aria-busy={submission.pending} onSubmit={submission.submit}>
      <BlockingFields pending={submission.pending}>
        <SettingsSection title={t("settings.organization.timePolicy.title")}>
          <form.Field name="timeMinimumUnitMinutes">
            {(field) => (
              <SettingsRow
                control="fill"
                description={t(
                  "settings.organization.timePolicy.minimumUnitHelp",
                )}
                id={`${id}-unit`}
                interaction="label"
                title={t("settings.organization.timePolicy.minimumUnit")}
              >
                <Select
                  {...submission.picker(field.name)}
                  disabled={disabled}
                  value={String(field.state.value)}
                  onValueChange={(value) => {
                    if (value !== null) {
                      field.handleChange(Number(value));
                      afterChange();
                    }
                  }}
                >
                  <SelectTrigger
                    aria-describedby={unitIds.description}
                    aria-labelledby={unitIds.label}
                    className="w-36"
                    id={unitIds.control}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {[
                      ...new Set([
                        ...TIME_UNIT_OPTIONS,
                        settings.timeMinimumUnitMinutes,
                      ]),
                    ]
                      .toSorted((a, b) => a - b)
                      .map((value) => (
                        <SelectItem key={value} value={String(value)}>
                          {t("guides.minutes", {
                            count: format.number(value),
                          })}
                        </SelectItem>
                      ))}
                  </SelectPopup>
                </Select>
              </SettingsRow>
            )}
          </form.Field>
          <form.Field name="timeEditWindowDays">
            {(field) => (
              <SettingsRow
                control="fill"
                description={t(
                  "settings.organization.timePolicy.editWindowHelp",
                )}
                footer={<PolicyFieldErrors errors={field.state.meta.errors} />}
                id={`${id}-window`}
                interaction="label"
                title={t("settings.organization.timePolicy.editWindow")}
              >
                <NumberInput
                  className="w-36"
                  disabled={disabled}
                  id={windowIds.control}
                  inputProps={{
                    "aria-describedby": windowIds.description,
                    "aria-labelledby": windowIds.label,
                    onBlur: field.handleBlur,
                  }}
                  min={0}
                  onValueChange={(next) => {
                    field.handleChange(next === null ? "" : String(next));
                    afterChange();
                  }}
                  step={1}
                  value={parseDecimalToken(field.state.value).unwrapOr(null)}
                />
              </SettingsRow>
            )}
          </form.Field>
          <form.Field name="timeLockedThroughMonth">
            {(field) => (
              <SettingsRow
                control="fill"
                description={t(
                  "settings.organization.timePolicy.lockedThroughHelp",
                )}
                footer={<PolicyFieldErrors errors={field.state.meta.errors} />}
                id={`${id}-month`}
                interaction="label"
                title={t("settings.organization.timePolicy.lockedThrough")}
              >
                <MonthLockPicker
                  popup={submission.picker(field.name)}
                  onEdit={onEdit}
                  describedBy={monthIds.description}
                  disabled={disabled}
                  id={monthIds.control}
                  today={today}
                  value={field.state.value}
                  onChange={(month) => {
                    field.handleChange(month);
                    afterChange();
                  }}
                />
                {field.state.value !== "" && (
                  <Button
                    disabled={disabled}
                    disabledReason={
                      mutation.isPending
                        ? t("common.saving")
                        : t("errors.api.forbidden")
                    }
                    onClick={() => {
                      field.handleChange("");
                      afterChange();
                    }}
                    type="button"
                    variant="ghost"
                  >
                    {t("common.clearDate")}
                  </Button>
                )}
              </SettingsRow>
            )}
          </form.Field>
          <form.Field name="timeNarrativeRequired">
            {(field) => (
              <SettingsRow
                description={t(
                  "settings.organization.timePolicy.narrativeRequiredHelp",
                )}
                id={`${id}-narrative`}
                interaction="label"
                title={t("settings.organization.timePolicy.narrativeRequired")}
              >
                <Switch
                  aria-describedby={narrativeIds.description}
                  aria-labelledby={narrativeIds.label}
                  checked={field.state.value}
                  disabled={disabled}
                  disabledReason={
                    mutation.isPending
                      ? t("common.saving")
                      : t("errors.api.forbidden")
                  }
                  id={narrativeIds.control}
                  onCheckedChange={(checked) => {
                    field.handleChange(checked);
                    afterChange();
                  }}
                />
              </SettingsRow>
            )}
          </form.Field>
        </SettingsSection>
        {mutation.error !== null && (
          <p className="text-destructive text-sm" role="alert">
            {errorKey === null ? mutation.error.message : t(errorKey)}
          </p>
        )}
        {conflict && !submission.pending && (
          <TimePolicyConflict onReload={release} />
        )}
        {canEdit && !conflict && dirty && (
          <SettingsSaveBar status={t("common.unsavedChanges")}>
            <Button
              disabled={mutation.isPending}
              disabledReason={t("common.saving")}
              loading={mutation.isPending}
              size="sm"
              type="submit"
            >
              {t("common.saveChanges")}
            </Button>
          </SettingsSaveBar>
        )}
      </BlockingFields>
    </Form>
  );
};
