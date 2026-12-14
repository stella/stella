import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import {
  INVOICE_LINE_INPUT_LIMITS,
  INVOICE_LINE_QUANTITY_PATTERN,
} from "@stll/api-contract";
import { quantityText } from "@stll/invoicing";
import {
  formatLocaleDecimalInput,
  formatLocaleMinorUnitsInput,
  localeInputText,
  parseLocaleDecimal,
  parseLocaleMinorUnits,
} from "@stll/money";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Field, FieldError } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  allExpensesQueryRoot,
  allInvoicesQueryRoot,
  allTimeEntriesQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { schemaFormOptions } from "@/lib/schema";
import type { invoiceByIdOptions } from "@/lib/workspaces/queries/invoices";

type InvoiceLine = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoiceByIdOptions>["queryFn"]>>
>["lines"][number];

type InvoiceLineEditorProps = {
  line: InvoiceLine;
  workspaceId: string;
  invoiceId: string;
  currency: string;
  editable: boolean;
  onDirtyChange?: (lineId: string, dirty: boolean) => void;
};

export const InvoiceLineEditor = ({
  line,
  workspaceId,
  invoiceId,
  currency,
  editable,
  onDirtyChange,
}: InvoiceLineEditorProps) => {
  // The flat fee keeps its snapshotted amount and cannot be removed; the
  // server refuses both, and a flat-fee invoice holds no other line.
  const isFlatFeeLine = line.billingPurpose === "flat_fee";
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const queryClient = useQueryClient();
  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: allInvoicesQueryRoot() }),
      queryClient.invalidateQueries({ queryKey: allTimeEntriesQueryRoot() }),
      queryClient.invalidateQueries({ queryKey: allExpensesQueryRoot() }),
    ]);
  };
  const endpoint = api
    .invoices({ workspaceId })({ invoiceId })
    .lines({ lineId: line.id });
  const reset = useMutation({
    mutationFn: async () =>
      unwrapApiResponse(
        await invokeCapability("invoices.lines.update", async (request) =>
          endpoint.patch({ resetToRecorded: true }, request),
        ),
      ),
    onSuccess: invalidate,
    onError: (error) => notifyUserError(error, t("billing.failedToSave")),
  });
  const remove = useMutation({
    mutationFn: async () =>
      unwrapApiResponse(
        await invokeCapability("invoices.lines.delete", async (request) =>
          endpoint.delete({}, request),
        ),
      ),
    onSuccess: invalidate,
    onError: (error) => notifyUserError(error, t("billing.failedToSave")),
  });
  const form = useForm(
    schemaFormOptions({
      schema: v.strictObject({
        description: v.pipe(
          v.string(),
          v.minLength(INVOICE_LINE_INPUT_LIMITS.descriptionMinChars),
          v.maxLength(INVOICE_LINE_INPUT_LIMITS.descriptionMaxChars),
        ),
        quantity: v.pipe(
          v.string(),
          v.rawTransform(({ dataset, addIssue, NEVER }) => {
            const parsed = parseLocaleDecimal({
              amount: dataset.value,
              locale,
              maximumFractionDigits: INVOICE_LINE_INPUT_LIMITS.quantityScale,
            });
            if (
              parsed.isErr() ||
              !new RegExp(INVOICE_LINE_QUANTITY_PATTERN, "u").test(parsed.value)
            ) {
              addIssue({ message: t("billing.invalidNumberFormat") });
              return NEVER;
            }
            return parsed.value;
          }),
        ),
        unitPrice: v.pipe(
          v.string(),
          v.rawTransform(({ dataset, addIssue, NEVER }) => {
            const parsed = parseLocaleMinorUnits({
              amount: dataset.value,
              currency,
              locale,
            });
            if (
              parsed.isErr() ||
              parsed.value < INVOICE_LINE_INPUT_LIMITS.unitPriceMinMinor
            ) {
              addIssue({ message: t("billing.invalidNumberFormat") });
              return NEVER;
            }
            return parsed.value;
          }),
        ),
      }),
      defaultValues: {
        description: line.description,
        quantity: formatLocaleDecimalInput({ amount: line.quantity, locale }),
        unitPrice: formatLocaleMinorUnitsInput({
          amountCents: line.unitPrice,
          currency,
          locale,
        }),
      },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        const result = await invokeCapability(
          "invoices.lines.update",
          async (request) =>
            endpoint.patch(
              {
                description: value.description,
                ...(!isFlatFeeLine &&
                quantityText(value.quantity) !== quantityText(line.quantity)
                  ? { quantity: value.quantity }
                  : {}),
                ...(!isFlatFeeLine && value.unitPrice !== line.unitPrice
                  ? {
                      unitPriceMinor: value.unitPrice,
                    }
                  : {}),
              },
              request,
            ),
        );
        if (result.error) {
          notifyUserError(result.error, t("billing.failedToSave"));
          return;
        }
        await invalidate();
      },
    }),
  );
  const edited =
    line.recordedDescription !== null &&
    (line.description !== line.recordedDescription ||
      quantityText(line.quantity) !== quantityText(line.recordedQuantity) ||
      line.unitPrice !== line.recordedUnitPrice ||
      Math.abs(line.netAmount) !==
        Math.abs(line.recordedNetAmount ?? line.netAmount));
  const isSubmitting = useSelector(form.store, (state) => state.isSubmitting);
  const isDirty = useSelector(form.store, (state) => !state.isDefaultValue);
  const isBusy = isSubmitting || reset.isPending || remove.isPending;
  const isDirtyOrSaving = isDirty || isBusy;
  useExternalSyncEffect(() => {
    if (!editable || onDirtyChange === undefined) {
      return undefined;
    }
    onDirtyChange(line.id, isDirtyOrSaving);
    return () => {
      onDirtyChange(line.id, false);
    };
  }, [editable, isDirtyOrSaving, line.id, onDirtyChange]);

  if (!editable) {
    return (
      <div className="grid grid-cols-1 gap-2 border-b p-4 last:border-0 sm:grid-cols-[1fr_7rem_9rem_9rem]">
        <p dir="auto">{line.description}</p>
        <p className="text-end tabular-nums">
          {format.number(
            parseDecimalToken(line.quantity, { sign: "unsigned" }).unwrap(
              "Stored invoice quantity must be a finite non-negative decimal",
            ),
          )}{" "}
          {line.unit}
        </p>
        <p className="text-end tabular-nums">
          {formatCurrencyAmount(line.unitPrice, currency)}
        </p>
        <p className="text-end tabular-nums">
          {formatCurrencyAmount(line.grossAmount, currency)}
        </p>
      </div>
    );
  }
  return (
    <div className="border-b p-4 last:border-0">
      <Form
        onSubmit={(event) => {
          event.preventDefault();
          detached(form.handleSubmit(), "invoice-lines.save-override");
        }}
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_7rem_9rem_9rem]">
          <form.Field name="description">
            {(field) => (
              <Field name={field.name}>
                <Input
                  aria-label={t("common.description")}
                  disabled={isBusy}
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
                <FieldError />
              </Field>
            )}
          </form.Field>
          <form.Field name="quantity">
            {(field) => (
              <Field name={field.name}>
                <Input
                  aria-label={t("billing.invoices.lineOverrides.quantity")}
                  dir="ltr"
                  disabled={isBusy}
                  inputMode="decimal"
                  readOnly={isFlatFeeLine}
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) =>
                    field.handleChange(localeInputText(event.target))
                  }
                />
                <FieldError />
              </Field>
            )}
          </form.Field>
          <form.Field name="unitPrice">
            {(field) => (
              <Field name={field.name}>
                <Input
                  aria-label={t("billing.invoiceComposer.rate")}
                  dir="ltr"
                  disabled={isBusy}
                  inputMode="decimal"
                  readOnly={isFlatFeeLine}
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) =>
                    field.handleChange(localeInputText(event.target))
                  }
                />
                <FieldError />
              </Field>
            )}
          </form.Field>
          <p className="self-center text-end tabular-nums">
            {formatCurrencyAmount(line.grossAmount, currency)}
          </p>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          {edited && (
            <p className="text-muted-foreground me-auto text-xs" dir="auto">
              {t("billing.invoices.lineOverrides.editedRecorded", {
                description: line.recordedDescription ?? line.description,
                quantity: format.number(
                  parseDecimalToken(line.recordedQuantity ?? line.quantity, {
                    sign: "unsigned",
                  }).unwrap(
                    "Recorded invoice quantity must be a finite non-negative decimal",
                  ),
                ),
                rate: formatCurrencyAmount(
                  line.recordedUnitPrice ?? line.unitPrice,
                  currency,
                ),
              })}
            </p>
          )}
          {!isFlatFeeLine && (
            <Button
              disabled={remove.isPending}
              disabledReason={t("common.removing")}
              onClick={() => remove.mutate()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("common.remove")}
            </Button>
          )}
          {edited && (
            <Button
              disabled={reset.isPending}
              disabledReason={t("common.saving")}
              onClick={() => reset.mutate()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("billing.invoices.lineOverrides.resetRecorded")}
            </Button>
          )}
          <form.Subscribe
            selector={(state) => ({
              dirty: !state.isDefaultValue,
              pending: state.isSubmitting,
            })}
          >
            {({ dirty, pending }) =>
              dirty && (
                <Button loading={pending} size="sm" type="submit">
                  {t("common.save")}
                </Button>
              )
            }
          </form.Subscribe>
        </div>
      </Form>
    </div>
  );
};
