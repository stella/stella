import { useId } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { EXPENSE_CATEGORIES, type ExpenseCategory } from "@stll/api-contract";
import { EXPENSE_MARKUP_PERCENT_MAX } from "@stll/api-contract/billing";
import {
  CURRENCY_CODE_LENGTH,
  currencyCodeSchema,
} from "@stll/api-contract/currency-code";
import {
  currencyMinorUnitDigits,
  EMPTY_LOCALE_INPUT_TEXT,
  formatLocaleMinorUnitsInput,
  localeInputText,
  parseLocaleMinorUnits,
} from "@stll/money";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { NumberInput } from "@stll/ui/number-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";

import { DEFAULT_CURRENCY } from "@/components/billing/format-currency";
import { MatterCombobox } from "@/components/billing/matter-combobox";
import { StoredNow } from "@/components/billing/stored-now";
import { useStoredExpense } from "@/components/billing/use-stored-expense";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { useDayReading } from "@/lib/organization/day-reading";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";

export type ExpenseFormValues = {
  matterId: string;
  dateIncurred: string;
  /** One value: minor units mean nothing without their currency. */
  money: { amount: number; currency: string };
  category: ExpenseCategory;
  description: string;
  billable: boolean;
  markup: number;
};

type ExpenseFormProps = {
  workspaceId: string;
  /** The zone the caller sends with the expense: the API reads "today" in it. */
  timezoneId: string;
  defaultValues?: Partial<ExpenseFormValues>;
  /**
   * What the person had already changed when the expense was read again; it
   * stays in the form, over the new values, and counts as not saved.
   */
  editedValues?: Partial<ExpenseFormValues> | undefined;
  /** What someone else changed meanwhile, said where it was edited here too. */
  storedValues?: Partial<ExpenseFormValues> | undefined;
  /** Why the expense can no longer be saved; what was typed stays. */
  refusal?: string | undefined;
  onSubmit: (values: ExpenseFormValues) => Promise<void>;
  /** The same expense is still being saved, by a form closed since. */
  busy?: boolean;
  onCancel?: () => void;
  submitLabel?: string;
  contextState?: ContextState;
};

type NormalizeAmountOptions = {
  amount: string;
  currency: string;
  locale: string;
};

/** A valid amount as the currency writes it, or null to leave it as typed. */
const normalizeAmount = ({
  amount,
  currency,
  locale,
}: NormalizeAmountOptions) => {
  const parsed = parseLocaleMinorUnits({ amount, currency, locale });
  return parsed.isErr() || parsed.value <= 0
    ? null
    : formatLocaleMinorUnitsInput({
        amountCents: parsed.value,
        currency,
        locale,
      });
};

type InitialAmountOptions = {
  amount: number | undefined;
  currency: string;
  locale: string;
};

/** The recorded amount as the currency writes it; empty for a new expense. */
const initialAmount = ({ amount, currency, locale }: InitialAmountOptions) =>
  amount === undefined || amount <= 0
    ? EMPTY_LOCALE_INPUT_TEXT
    : formatLocaleMinorUnitsInput({ amountCents: amount, currency, locale });

type TypedMoney = { amountInputValue: string; currency: string };

/** The amount and currency typed, once they read as one. */
const typedMoney = (
  { amountInputValue: amount, currency }: TypedMoney,
  locale: string,
) => {
  const parsed = parseLocaleMinorUnits({ amount, currency, locale });
  return parsed.isErr() ? {} : { money: { amount: parsed.value, currency } };
};

type AmountPlaceholderOptions = { currency: string; locale: string };

const amountPlaceholder = ({ currency, locale }: AmountPlaceholderOptions) => {
  const digits = currencyMinorUnitDigits(currency);
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  }).format(350);
};

type ExpenseFormActionsProps = {
  onCancel: (() => void) | undefined;
  pending: boolean;
  refusal: string | undefined;
  submitLabel: string | undefined;
};

const ExpenseFormActions = ({
  onCancel,
  pending,
  refusal,
  submitLabel,
}: ExpenseFormActionsProps) => {
  const t = useTranslations("common");
  return (
    <>
      {refusal !== undefined && (
        <p className="text-destructive text-sm" role="alert">
          {refusal}
        </p>
      )}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button onClick={onCancel} type="button" variant="outline">
            {t("cancel")}
          </Button>
        )}
        <Button
          disabled={refusal !== undefined}
          disabledReason={refusal}
          loading={pending}
          type="submit"
        >
          {submitLabel ?? t("save")}
        </Button>
      </div>
    </>
  );
};

type ContextState = "available" | "unavailable";

const useExpenseSchema = (contextState: ContextState) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  return v.pipe(
    v.strictObject({
      matterId: v.pipe(
        v.string(),
        v.check(
          (matterId) => matterId.length > 0 || contextState === "unavailable",
          t("billing.matterRequired"),
        ),
      ),
      dateIncurred: v.string(),
      // One message per field: stop at the first failing currency check.
      currency: v.config(
        v.message(
          currencyCodeSchema,
          t("billing.sellerProfiles.invalidCurrency"),
        ),
        { abortPipeEarly: true },
      ),
      category: v.picklist(EXPENSE_CATEGORIES),
      description: v.string(),
      billable: v.boolean(),
      markup: v.number(),
      amountInputValue: v.string(),
    }),
    // Scale typed text against the submitted currency after validation so
    // decimal precision is preserved for minor-unit conversion.
    v.rawTransform(({ addIssue, dataset, NEVER }) => {
      const { amountInputValue, currency, ...rest } = dataset.value;
      const refuseAmount = (message: string) => {
        addIssue({
          message,
          path: [
            {
              type: "object",
              origin: "value",
              input: dataset.value,
              key: "amountInputValue",
              value: amountInputValue,
            },
          ],
        });
        return NEVER;
      };
      const amountResult = parseLocaleMinorUnits({
        amount: amountInputValue,
        currency,
        locale,
      });
      if (amountResult.isErr()) {
        return refuseAmount(
          t(
            amountResult.error.reason === "empty"
              ? "common.required"
              : "billing.invalidNumberFormat",
          ),
        );
      }
      const amount = amountResult.value;
      if (amount <= 0) {
        return refuseAmount(t("billing.amountMustBePositive"));
      }
      return { ...rest, money: { amount, currency } };
    }),
  );
};

export const ExpenseForm = ({
  workspaceId,
  timezoneId,
  defaultValues,
  editedValues,
  storedValues,
  refusal,
  onSubmit,
  busy = false,
  onCancel,
  submitLabel,
  contextState = "available",
}: ExpenseFormProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const fieldId = useId();
  const initial = { ...defaultValues, ...editedValues };
  const initialCurrency = initial.money?.currency ?? DEFAULT_CURRENCY;
  const schema = useExpenseSchema(contextState);
  const day = useDayReading(timezoneId);
  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: {
        matterId: initial.matterId ?? "",
        dateIncurred: initial.dateIncurred ?? day.today,
        currency: initialCurrency,
        category: initial.category ?? "other",
        description: initial.description ?? "",
        billable: initial.billable ?? true,
        markup: initial.markup ?? 0,
        amountInputValue: initialAmount({
          amount: initial.money?.amount,
          currency: initialCurrency,
          locale,
        }),
      },
      onSubmit: async ({ value }) => {
        await onSubmit(value);
      },
    }),
  );

  const submission = useBlockingSubmission({
    busy,
    onSubmit: async () => await form.handleSubmit(),
  });
  const currentCurrency = useSelector(form.store, (s) => s.values.currency);
  // Read whole only while there is a change to say beside a field.
  const values = useSelector(form.store, (state) =>
    storedValues === undefined ? undefined : state.values,
  );
  const stored = useStoredExpense({
    stored: storedValues,
    edited: editedValues,
    current:
      values === undefined ? {} : { ...values, ...typedMoney(values, locale) },
    take: {
      matterId: (value) => form.setFieldValue("matterId", value),
      dateIncurred: (value) => form.setFieldValue("dateIncurred", value),
      money: ({ amount, currency }) => {
        form.setFieldValue("currency", currency);
        form.setFieldValue(
          "amountInputValue",
          initialAmount({ amount, currency, locale }),
        );
      },
      category: (value) => form.setFieldValue("category", value),
      description: (value) => form.setFieldValue("description", value),
      billable: (value) => form.setFieldValue("billable", value),
      markup: (value) => form.setFieldValue("markup", value),
    },
  });
  const { formErrors, dirty } = useSelector(form.store, (state) => ({
    formErrors: toFormErrors(state.fieldMeta),
    dirty: editedValues !== undefined || !state.isDefaultValue,
  }));

  return (
    <Form
      dirty={dirty}
      onDiscard={() => form.reset()}
      errors={formErrors}
      aria-busy={submission.pending}
      onSubmit={submission.submit}
    >
      <BlockingFields pending={submission.pending}>
        <form.Field name="matterId">
          {(field) => (
            <Field name={field.name}>
              <FieldLabel>{t("common.matter")}</FieldLabel>
              {contextState === "unavailable" && field.state.value === "" ? (
                <span>{t("common.unavailable")}</span>
              ) : (
                <MatterCombobox
                  popup={submission.picker(field.name)}
                  onChange={field.handleChange}
                  stored={stored.matterId}
                  value={field.state.value}
                  workspaceId={workspaceId}
                />
              )}
              <FieldError />
            </Field>
          )}
        </form.Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-1 flex-col gap-1.5">
            <Label htmlFor={`${fieldId}-date`} id={`${fieldId}-date-label`}>
              {t("billing.expenses.dateIncurred")}
            </Label>
            <form.Field name="dateIncurred">
              {(field) => (
                <DatePickerPopover
                  day={day}
                  {...submission.picker(field.name)}
                  id={`${fieldId}-date`}
                  labelledBy={`${fieldId}-date-label`}
                  onChange={(value) => field.handleChange(value ?? "")}
                  value={field.state.value}
                  yearlessDate="latest"
                  variant="field"
                />
              )}
            </form.Field>
            <StoredNow change={stored.dateIncurred} />
          </div>

          <div className="flex flex-1 flex-col gap-1.5">
            <Label htmlFor={`${fieldId}-category`}>
              {t("common.category")}
            </Label>
            <form.Field name="category">
              {(field) => (
                <Select
                  {...submission.picker(field.name)}
                  onValueChange={(value) => {
                    if (value) {
                      field.handleChange(value);
                    }
                  }}
                  value={field.state.value}
                >
                  <SelectTrigger id={`${fieldId}-category`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {EXPENSE_CATEGORIES.map((cat) => (
                      <SelectItem key={cat} value={cat}>
                        {t(`billing.expenses.categories.${cat}`)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
            </form.Field>
            <StoredNow change={stored.category} />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex gap-3">
            <form.Field name="amountInputValue">
              {(field) => (
                <Field className="flex-1" name={field.name}>
                  <FieldLabel>{t("billing.amount")}</FieldLabel>
                  <Input
                    dir="ltr"
                    inputMode="decimal"
                    onBlur={() => {
                      field.handleBlur();
                      const normalized = normalizeAmount({
                        amount: field.state.value,
                        currency: currentCurrency,
                        locale,
                      });
                      if (normalized !== null) {
                        field.handleChange(normalized);
                      }
                    }}
                    onChange={(e) =>
                      field.handleChange(localeInputText(e.currentTarget))
                    }
                    placeholder={amountPlaceholder({
                      currency: currentCurrency,
                      locale,
                    })}
                    value={field.state.value}
                  />
                  <FieldError />
                </Field>
              )}
            </form.Field>
            <form.Field name="currency">
              {(field) => (
                <Field className="w-20" name={field.name}>
                  <FieldLabel>{t("common.currency")}</FieldLabel>
                  <Input
                    dir="ltr"
                    maxLength={CURRENCY_CODE_LENGTH}
                    onChange={(e) =>
                      field.handleChange(e.currentTarget.value.toUpperCase())
                    }
                    value={field.state.value}
                  />
                  <FieldError />
                </Field>
              )}
            </form.Field>
          </div>
          <StoredNow change={stored.money} />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${fieldId}-description`}>
            {t("common.description")}
          </Label>
          <form.Field name="description">
            {(field) => (
              <Textarea
                id={`${fieldId}-description`}
                onChange={(e) => field.handleChange(e.currentTarget.value)}
                placeholder={t("billing.expenses.descriptionPlaceholder")}
                rows={3}
                value={field.state.value}
              />
            )}
          </form.Field>
          <StoredNow change={stored.description} />
        </div>

        <div className="flex gap-3">
          <form.Field name="billable">
            {(field) => (
              <div className="flex items-center gap-2">
                <Checkbox
                  checked={field.state.value}
                  id={`${fieldId}-billable`}
                  onCheckedChange={(checked) => field.handleChange(checked)}
                />
                <Label htmlFor={`${fieldId}-billable`}>
                  {t("billing.billable")}
                </Label>
              </div>
            )}
          </form.Field>

          <div className="flex items-center gap-2">
            <Label htmlFor={`${fieldId}-markup`}>
              {t("billing.expenses.markup")}
            </Label>
            <form.Field name="markup">
              {(field) => (
                <NumberInput
                  className="w-16"
                  id={`${fieldId}-markup`}
                  // A whole percentage, as the old integer parse kept it.
                  format={{ maximumFractionDigits: 0 }}
                  max={EXPENSE_MARKUP_PERCENT_MAX}
                  min={0}
                  onValueChange={(value) => {
                    field.handleChange(value === null ? 0 : Math.trunc(value));
                  }}
                  value={field.state.value}
                />
              )}
            </form.Field>
          </div>
        </div>
        <StoredNow change={stored.billable} />
        <StoredNow change={stored.markup} />

        <ExpenseFormActions
          onCancel={onCancel}
          pending={submission.pending}
          refusal={refusal}
          submitLabel={submitLabel}
        />
      </BlockingFields>
    </Form>
  );
};
