import { useForm, useSelector } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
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
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  InvoiceActionButton,
  useInvoiceBlock,
} from "@/features/billing/invoice-transition";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  allExpensesQueryRoot,
  allInvoicesQueryRoot,
  allTimeEntriesQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { schemaFormOptions } from "@/lib/schema";
import { useResourceMutation } from "@/lib/workspace-realtime";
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
  /** Issuing was refused for want of a legal basis on the lines without VAT. */
  exemptionReasonMissing: boolean;
  onDirtyChange?: (lineId: string, dirty: boolean) => void;
};

type InvoiceLineWritesOptions = {
  workspaceId: string;
  invoiceId: string;
  lineId: InvoiceLine["id"];
};

const useInvoiceLineWrites = ({
  workspaceId,
  invoiceId,
  lineId,
}: InvoiceLineWritesOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  // An invoice can bill several matters, each holding its own lists. Awaiting
  // the refresh keeps the line locked until the saved values arrive: they
  // remount this editor, which would drop an edit begun in between. Joining the
  // fetch the resource mutation already started avoids a second request.
  const refreshInvoice = async (_data: unknown, error: unknown) => {
    if (error !== null && !isUnconfirmedWriteError(error)) {
      return;
    }
    await Promise.all(
      [
        allInvoicesQueryRoot(),
        allTimeEntriesQueryRoot(),
        allExpensesQueryRoot(),
      ].map(
        async (queryKey) =>
          await queryClient.invalidateQueries(
            { queryKey },
            { cancelRefetch: false },
          ),
      ),
    );
  };
  const onError = (error: unknown) =>
    notifyUserError(error, t("billing.failedToSave"));
  const endpoint = api
    .invoices({ workspaceId })({ invoiceId })
    .lines({ lineId });
  const update = useResourceMutation({
    resource: { mutation: "updateInvoiceLine" },
    mutationFn: async ({
      body,
    }: {
      workspaceId: string;
      body: Parameters<typeof endpoint.patch>[0];
    }) =>
      unwrapApiResponse(
        await invokeCapability("invoices.lines.update", async (request) =>
          endpoint.patch(body, request),
        ),
      ),
    onSettled: refreshInvoice,
    onError,
  });
  const remove = useResourceMutation({
    resource: { mutation: "deleteInvoiceLine" },
    mutationFn: async (_variables: { workspaceId: string }) =>
      unwrapApiResponse(
        await invokeCapability("invoices.lines.delete", async (request) =>
          endpoint.delete({}, request),
        ),
      ),
    onSettled: refreshInvoice,
    onError,
  });
  return { update, remove };
};

/** Whether the line says something other than the work it was made from. */
const isEdited = (line: InvoiceLine): boolean =>
  line.recordedDescription !== null &&
  (line.description !== line.recordedDescription ||
    quantityText(line.quantity) !== quantityText(line.recordedQuantity) ||
    line.unitPrice !== line.recordedUnitPrice ||
    Math.abs(line.netAmount) !==
      Math.abs(line.recordedNetAmount ?? line.netAmount));

export const InvoiceLineEditor = ({
  line,
  workspaceId,
  invoiceId,
  currency,
  editable,
  exemptionReasonMissing,
  onDirtyChange,
}: InvoiceLineEditorProps) => {
  // Only some countries want the basis from a seller outside VAT, so that line
  // asks for it once it was missed.
  const asksExemptionReason =
    line.vatTreatment === "exempt" ||
    line.exemptionReason !== null ||
    (exemptionReasonMissing && line.vatTreatment === "not_vat_payer");
  // The flat fee keeps its snapshotted amount and cannot be removed; the
  // server refuses both, and a flat-fee invoice holds no other line.
  const isFlatFeeLine = line.billingPurpose === "flat_fee";
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const { update, remove } = useInvoiceLineWrites({
    workspaceId,
    invoiceId,
    lineId: line.id,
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
        exemptionReason: v.pipe(
          v.string(),
          v.trim(),
          v.maxLength(INVOICE_LINE_INPUT_LIMITS.exemptionReasonMaxChars),
          v.transform((reason) => (reason === "" ? null : reason)),
        ),
      }),
      defaultValues: {
        exemptionReason: line.exemptionReason ?? "",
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
        await update.mutateAsync({
          workspaceId,
          body: {
            description: value.description,
            ...(value.exemptionReason === line.exemptionReason
              ? {}
              : { exemptionReason: value.exemptionReason }),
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
        });
      },
    }),
  );
  const edited = isEdited(line);
  const isSubmitting = useSelector(form.store, (state) => state.isSubmitting);
  const isDirty = useSelector(form.store, (state) => !state.isDefaultValue);
  const isBusy = isSubmitting || update.isPending || remove.isPending;
  const block = useInvoiceBlock();
  const isLocked = isBusy || block !== undefined;
  const busyReason = remove.isPending
    ? t("common.removing")
    : t("common.saving");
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
                  disabled={isLocked}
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
                  disabled={isLocked}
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
                  disabled={isLocked}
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
        {asksExemptionReason && (
          <form.Field name="exemptionReason">
            {(field) => (
              <Field className="mt-2" name={field.name}>
                <FieldLabel>{t("eInvoice.exemptionReason")}</FieldLabel>
                <Input
                  disabled={isLocked}
                  maxLength={INVOICE_LINE_INPUT_LIMITS.exemptionReasonMaxChars}
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
                <FieldError />
              </Field>
            )}
          </form.Field>
        )}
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
            <InvoiceActionButton
              disabled={isBusy}
              disabledReason={busyReason}
              onClick={() => remove.mutate({ workspaceId })}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("common.remove")}
            </InvoiceActionButton>
          )}
          {edited && (
            <InvoiceActionButton
              disabled={isBusy}
              disabledReason={busyReason}
              onClick={() =>
                update.mutate({ workspaceId, body: { resetToRecorded: true } })
              }
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("billing.invoices.lineOverrides.resetRecorded")}
            </InvoiceActionButton>
          )}
          <form.Subscribe
            selector={(state) => ({
              dirty: !state.isDefaultValue,
              pending: state.isSubmitting,
            })}
          >
            {({ dirty, pending }) =>
              dirty && (
                <InvoiceActionButton
                  disabled={isBusy && !pending}
                  disabledReason={busyReason}
                  loading={pending}
                  size="sm"
                  type="submit"
                >
                  {t("common.save")}
                </InvoiceActionButton>
              )
            }
          </form.Subscribe>
        </div>
      </Form>
    </div>
  );
};
