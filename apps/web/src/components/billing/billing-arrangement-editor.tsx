import { useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import type * as v from "valibot";

import { RESOURCE_TYPE, resourceRef, toResourceName } from "@stll/api-contract";
import {
  BPS_PER_PERCENTAGE_POINT,
  EMPTY_ARRANGEMENT_REVISION,
} from "@stll/api-contract/billing";
import { CURRENCY_CODE_LENGTH } from "@stll/api-contract/currency-code";
import {
  EMPTY_LOCALE_INPUT_TEXT,
  formatLocaleDecimalInput,
  localeInputText,
} from "@stll/money";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { ChevronDownIcon, ChevronRightIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";

import { majorUnitInput } from "@/components/billing/amount-input.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { useScreenAction } from "@/lib/capabilities/screen-actions";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { queryView } from "@/lib/query-view.logic";
import { ratesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { hourlyArrangementSchema } from "./billing-arrangement-editor.logic";

const arrangementKeys = { all: ratesQueryRoot };

type ArrangementOptions = { workspaceId: string };

const arrangementOptions = (
  grant: BillingReadGrant,
  { workspaceId }: ArrangementOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [...arrangementKeys.all(workspaceId), "arrangement"],
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api
            .rates({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .arrangement.get({ grant, fetch: { signal } }),
        ),
    }),
    {
      // Organization events left out for rate_table: the arrangement is the matter's own.
      // Organization events left out for rate_entry: the arrangement is the matter's own.
      resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
      scope: { type: "workspace", workspaceId },
    },
  );

type Arrangement =
  NonNullable<ReturnType<typeof arrangementOptions>["queryFn"]> extends (
    ...args: never[]
  ) => infer Response
    ? Awaited<Response> extends { arrangement: infer Value }
      ? Value
      : never
    : never;

export const BillingArrangementEditor = ({
  grant,
  workspaceId,
}: ArrangementOptions & { grant: BillingReadGrant }) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  // Pin the original revision, including an empty configuration, on first edit.
  // A refresh may replace the entire form with a flat-fee notice.
  const [draft, setDraft] = useState<{ arrangement: Arrangement } | null>(null);
  const view = queryView(
    useQuery({ ...arrangementOptions(grant, { workspaceId }), enabled: open }),
  );
  const latest = view.type === "items" ? view.items : null;
  const source = draft ?? latest;
  return (
    <div className="rounded-md border p-3">
      <Collapsible onOpenChange={setOpen} open={open}>
        <CollapsibleTrigger
          render={<Button className="w-full" variant="plain" />}
        >
          <span className="flex items-center gap-1.5 text-sm font-medium">
            {open ? (
              <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" />
            ) : (
              <DirectionalIcon
                className="text-muted-foreground size-3.5 shrink-0"
                icon={ChevronRightIcon}
              />
            )}
            {t("billing.arrangement.title")}
          </span>
        </CollapsibleTrigger>
        {/* Kept mounted so collapsing the section never drops a draft the user
          has not saved yet. */}
        <CollapsiblePanel keepMounted>
          {open && <QueryViewFeedback view={view} />}
          {source &&
            (source.arrangement?.mode === "flat_fee" ? (
              <p className="text-muted-foreground mt-3 text-sm">
                {t("billing.arrangement.flatFee")}
              </p>
            ) : (
              <HourlyArrangementForm
                key={source.arrangement?.revision ?? "initial"}
                arrangement={source.arrangement}
                grant={grant}
                stale={
                  latest !== null &&
                  source.arrangement?.revision !== latest.arrangement?.revision
                }
                onDirtyChange={(dirty) => {
                  if (dirty) {
                    setDraft(source);
                  } else {
                    // A save may finish after Reload mounted a different editor.
                    setDraft((current) =>
                      current === source ? null : current,
                    );
                  }
                }}
                workspaceId={workspaceId}
              />
            ))}
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};

const HourlyArrangementForm = ({
  arrangement,
  grant,
  stale,
  onDirtyChange,
  workspaceId,
}: {
  arrangement: Arrangement;
  grant: BillingReadGrant;
  stale: boolean;
  onDirtyChange: (dirty: boolean) => void;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  useScreenAction({
    capability: "rates.arrangement.update",
    resource: toResourceName(
      resourceRef({
        type: RESOURCE_TYPE.WORKSPACE,
        id: toSafeId<"workspace">(workspaceId),
      }),
    ),
  });
  const save = useResourceMutation({
    resource: { mutation: "updateRateArrangement" },
    mutationFn: async ({
      workspaceId: _workspaceId,
      ...body
    }: v.InferOutput<ReturnType<typeof hourlyArrangementSchema>> & {
      workspaceId: string;
    }) =>
      await invokeCapability("rates.arrangement.update", async (request) =>
        unwrapApiResponse(
          await api
            .rates({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .arrangement.put(
              {
                mode: "hourly",
                ...body,
                revision: arrangement?.revision ?? EMPTY_ARRANGEMENT_REVISION,
              },
              request,
            ),
        ),
      ),
    onSuccess: (saved) => {
      queryClient.setQueryData(
        arrangementOptions(grant, { workspaceId }).queryKey,
        (current) =>
          current?.arrangement && current.arrangement.revision >= saved.revision
            ? current
            : { arrangement: saved },
      );
      onDirtyChange(false);
    },
    onError: async (error) => {
      if (APIError.is(error) && error.code === "billing_arrangement_stale") {
        await queryClient.invalidateQueries({
          queryKey: arrangementOptions(grant, { workspaceId }).queryKey,
        });
      }
      analytics.captureError(error, {
        fingerprintKey: "HourlyArrangementForm:save",
        scope: { type: "handler", handlerId: "HourlyArrangementForm:save" },
      });
      notifyUserError(error, t("common.somethingWentWrong"));
    },
  });
  const refusedRevision =
    APIError.is(save.error) && save.error.code === "billing_arrangement_stale";
  const hourly = arrangement?.mode === "hourly" ? arrangement : null;
  const currency = hourly?.currency ?? "USD";
  const schema = hourlyArrangementSchema(
    t("billing.arrangement.invalidCap"),
    locale,
  );
  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: {
        currency,
        capAmount:
          hourly && "capAmount" in hourly
            ? majorUnitInput(hourly.capAmount, currency, locale)
            : EMPTY_LOCALE_INPUT_TEXT,
        capMinutes:
          hourly && "capMinutes" in hourly
            ? formatLocaleDecimalInput({
                amount: `${hourly.capMinutes}`,
                locale,
              })
            : EMPTY_LOCALE_INPUT_TEXT,
        alertThreshold:
          hourly && "alertThresholdBps" in hourly
            ? formatLocaleDecimalInput({
                amount: `${hourly.alertThresholdBps / BPS_PER_PERCENTAGE_POINT}`,
                locale,
              })
            : formatLocaleDecimalInput({ amount: "80", locale }),
      },
      onSubmit: async ({ value }) => {
        if (!stale && !refusedRevision) {
          await save.mutateAsync({ ...value, workspaceId });
        }
      },
    }),
  );
  const { errors, dirty, submitting } = useSelector(form.store, (state) => ({
    errors: toFormErrors(state.fieldMeta),
    dirty: !state.isDefaultValue,
    submitting: state.isSubmitting,
  }));
  const discard = () => {
    form.reset();
    onDirtyChange(false);
  };
  return (
    <Form
      className="mt-3"
      density="snug"
      dirty={dirty}
      onDiscard={discard}
      errors={errors}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        detached(form.handleSubmit(), "billing-arrangement-editor.submit");
      }}
    >
      {(
        [
          { name: "currency", label: "common.currency", mode: "text" },
          {
            name: "capAmount",
            label: "billing.arrangement.amountCap",
            mode: "decimal",
          },
          {
            name: "capMinutes",
            label: "billing.arrangement.minuteCap",
            mode: "numeric",
          },
          {
            name: "alertThreshold",
            label: "billing.arrangement.alertThreshold",
            mode: "decimal",
          },
        ] as const
      ).map(({ name, label, mode }) => (
        <form.Field key={name} name={name}>
          {(field) => (
            <Field name={field.name}>
              <FieldLabel>{t(label)}</FieldLabel>
              <Input
                readOnly={submitting}
                dir="ltr"
                inputMode={mode}
                maxLength={
                  name === "currency" ? CURRENCY_CODE_LENGTH : undefined
                }
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(event) => {
                  field.handleChange(
                    name === "currency"
                      ? event.currentTarget.value.toUpperCase()
                      : localeInputText(event.currentTarget),
                  );
                  onDirtyChange(!form.state.isDefaultValue);
                }}
              />
              <FieldError />
            </Field>
          )}
        </form.Field>
      ))}
      {stale || refusedRevision ? (
        <div>
          <p role="status">
            {t("common.stale")}
            {stale && <> · {t("common.reloadDiscardChanges")}</>}
          </p>
          {stale && (
            <Button type="button" onClick={discard}>
              {t("common.reload")}
            </Button>
          )}
        </div>
      ) : (
        <Button
          className="self-end"
          size="sm"
          type="submit"
          disabled={submitting}
          disabledReason={t("common.saving")}
        >
          {t("common.save")}
        </Button>
      )}
    </Form>
  );
};
