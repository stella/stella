import { useId } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { NUMBER_SERIES_LIMITS } from "@stll/api-contract/billing";
import { MAX_NUMBER_SEQUENCE } from "@stll/api-contract/number-sequence";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DialogFooter, DialogPanel } from "@stll/ui/dialog";
import { DottedDetail } from "@stll/ui/dotted-detail";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { INVOICE_DOCUMENT_TYPE_LABELS } from "@/components/billing/invoice-document-type";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import type {
  NumberSeries,
  NumberSeriesInput,
} from "@/lib/organization/number-series";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";

import {
  DEFAULT_NUMBER_SERIES_PATTERN,
  NUMBER_SERIES_PADDING_OPTIONS,
  numberSeriesDraft,
  numberSeriesFormSchema,
} from "./number-series-form.logic";
import { NumberSeriesDraftPreview } from "./number-series-preview";
import { NumberSeriesSellerPicker } from "./number-series-seller-picker";

type NumberSeriesFormProps = {
  organizationId: string;
  series?: NumberSeries;
  pending: boolean;
  onSubmit: (values: NumberSeriesInput) => Promise<void>;
  onCancel: () => void;
};
export const NumberSeriesForm = ({
  organizationId,
  series,
  pending,
  onSubmit,
  onCancel,
}: NumberSeriesFormProps) => {
  const t = useTranslations();
  const id = useId();
  const patternLabel = t("billing.numberSeries.pattern");
  const format = useFormatter();
  const schema = numberSeriesFormSchema({
    required: t("common.required"),
    invalidField: t("errors.actionFailed"),
    invalidNextSequence: t(
      "settings.organization.sso.active.seatLimitInvalid",
      { max: format.number(MAX_NUMBER_SEQUENCE) },
    ),
  });
  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: {
        name: series?.name ?? "",
        documentType: series?.documentType ?? "invoice",
        pattern: series?.pattern ?? DEFAULT_NUMBER_SERIES_PATTERN,
        padding: series?.padding ?? 4,
        sellerProfileId: series?.sellerProfileId ?? null,
        nextSequence: "",
      },
      onSubmit: async ({ value }) => {
        if (!pending) {
          await onSubmit(value);
        }
      },
    }),
  );
  const { errors, dirty } = useSelector(form.store, (state) => ({
    errors: toFormErrors(state.fieldMeta),
    dirty: !state.isDefaultValue,
  }));
  const isSubmitting = useSelector(form.store, (state) => state.isSubmitting);
  const disabled = pending || isSubmitting;
  const values = useSelector(form.store, (state) => state.values);

  return (
    <Form
      dirty={dirty}
      onDiscard={() => form.reset()}
      errors={errors}
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) {
          detached(form.handleSubmit(), "number-series-form.submit");
        }
      }}
    >
      <DialogPanel>
        <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-4">
          <form.Field name="name">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel htmlFor={`${id}-name`}>
                  {t("billing.numberSeries.name")}
                </FieldLabel>
                <Input
                  id={`${id}-name`}
                  maxLength={NUMBER_SERIES_LIMITS.nameMaxLength}
                  required
                  onBlur={field.handleBlur}
                  onChange={(event) =>
                    field.handleChange(event.currentTarget.value)
                  }
                  value={field.state.value}
                />
                <FieldError />
              </Field>
            )}
          </form.Field>
          <form.Field name="documentType">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel htmlFor={`${id}-type`}>
                  {t("billing.numberSeries.documentType")}
                </FieldLabel>
                <Select
                  disabled={disabled || series !== undefined}
                  value={field.state.value}
                  onValueChange={(value) => {
                    if (v.is(schema.entries.documentType, value)) {
                      field.handleChange(value);
                    }
                  }}
                >
                  <SelectTrigger id={`${id}-type`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {Object.entries(INVOICE_DOCUMENT_TYPE_LABELS).map(
                      ([value, label]) => (
                        <SelectItem key={value} value={value}>
                          {t(label)}
                        </SelectItem>
                      ),
                    )}
                  </SelectPopup>
                </Select>
                <FieldError />
              </Field>
            )}
          </form.Field>
          <form.Field name="pattern">
            {(field) => (
              <Field name={field.name}>
                <div className="text-sm font-medium">
                  <DottedDetail
                    title={patternLabel}
                    detail={
                      <>
                        {t("billing.numberSeries.patternHelp")}{" "}
                        {t("organization.matterNumber.tokenHelp")}
                        <span className="mt-1 block">
                          {t("common.emptyScreen.example")}{" "}
                          <code dir="ltr">
                            {DEFAULT_NUMBER_SERIES_PATTERN} → 2026-0001
                          </code>
                        </span>
                      </>
                    }
                  >
                    {patternLabel}
                  </DottedDetail>
                </div>
                <Input
                  id={`${id}-pattern`}
                  aria-label={patternLabel}
                  dir="ltr"
                  maxLength={NUMBER_SERIES_LIMITS.patternMaxLength}
                  required
                  onBlur={field.handleBlur}
                  onChange={(event) =>
                    field.handleChange(event.currentTarget.value)
                  }
                  value={field.state.value}
                />
                {series && (
                  <FieldDescription>
                    {t("billing.numberSeries.editRestriction")}
                  </FieldDescription>
                )}
                <FieldError />
              </Field>
            )}
          </form.Field>
          <form.Field name="padding">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel htmlFor={`${id}-padding`}>
                  {t("billing.numberSeries.padding")}
                </FieldLabel>
                <Select
                  value={field.state.value}
                  onValueChange={(value) => {
                    if (v.is(schema.entries.padding, value)) {
                      field.handleChange(value);
                    }
                  }}
                >
                  <SelectTrigger id={`${id}-padding`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {NUMBER_SERIES_PADDING_OPTIONS.map((value) => (
                      <SelectItem key={value} value={value}>
                        {format.number(value)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <FieldError />
              </Field>
            )}
          </form.Field>
          <form.Field name="sellerProfileId">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel htmlFor={`${id}-seller`}>
                  {t("billing.numberSeries.sellerProfile")}
                </FieldLabel>
                <NumberSeriesSellerPicker
                  id={`${id}-seller`}
                  disabled={disabled}
                  value={field.state.value}
                  onChange={field.handleChange}
                />
                <FieldError />
              </Field>
            )}
          </form.Field>
          <form.Field name="nextSequence">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel htmlFor={`${id}-next`}>
                  {t("billing.numberSeries.nextSequence")}
                </FieldLabel>
                <Input
                  id={`${id}-next`}
                  dir="ltr"
                  inputMode="numeric"
                  onBlur={field.handleBlur}
                  onChange={(event) =>
                    field.handleChange(event.currentTarget.value)
                  }
                  value={field.state.value}
                />
                <FieldDescription>
                  {t("billing.numberSeries.nextSequenceHelp")}
                </FieldDescription>
                <FieldError />
              </Field>
            )}
          </form.Field>
          <NumberSeriesDraftPreview
            draft={numberSeriesDraft(schema, values, series?.id)}
            organizationId={organizationId}
          />
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={disabled}
              disabledReason={t("common.saving")}
              type="button"
              variant="outline"
              onClick={onCancel}
            >
              {t("common.cancel")}
            </Button>
          }
          main={
            <Button
              disabled={disabled}
              disabledReason={t("common.saving")}
              type="submit"
            >
              {t("common.save")}
            </Button>
          }
        />
      </DialogFooter>
    </Form>
  );
};
