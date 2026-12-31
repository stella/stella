import { useRef } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import {
  INVOICE_HOUR_UNIT,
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
import { Field, FieldError } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  InvoiceActionButton,
  InvoiceConfirm,
  useInvoiceBlock,
} from "@/features/billing/invoice-transition";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import {
  allExpensesQueryRoot,
  allInvoicesQueryRoot,
  allTimeEntriesQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { schemaFormOptions } from "@/lib/schema";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { formatHours } from "@/lib/workspaces/format-duration";
import type { invoiceByIdOptions } from "@/lib/workspaces/queries/invoices";

import { takeStoredValues } from "./invoice-line-editor.logic";
import type { LineValues } from "./invoice-line-editor.logic";

type InvoiceLine = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoiceByIdOptions>["queryFn"]>>
>["lines"][number];

type InvoiceLineEditorProps = {
  line: InvoiceLine;
  /** When the invoice was last read, also where the line came back the same. */
  readAt: number;
  workspaceId: string;
  invoiceId: string;
  currency: string;
  editable: boolean;
  onDirtyChange?: (lineId: string, dirty: boolean) => void;
};

type InvoiceLineWritesOptions = {
  workspaceId: string;
  invoiceId: string;
  lineId: InvoiceLine["id"];
  /** The server stored what was saved from the fields holding this now. */
  onSaved: (typed: LineValues) => void;
};

const useInvoiceLineWrites = ({
  workspaceId,
  invoiceId,
  lineId,
  onSaved,
}: InvoiceLineWritesOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  // An invoice can bill several matters, each holding its own lists. Awaiting
  // the refresh keeps the line locked until the saved values arrive: they
  // replace what was typed. Joining the fetch the resource mutation already
  // started avoids a second request.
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
      /** Reads the fields, where they are what is saved: a newer value can
       *  reach one of them before the reply does. */
      readFields?: () => LineValues;
    }) =>
      unwrapApiResponse(
        await invokeCapability("invoices.lines.update", async (request) =>
          endpoint.patch(body, request),
        ),
      ),
    onSuccess: (_line, { readFields }) => {
      if (readFields !== undefined) {
        onSaved(readFields());
      }
    },
    onSettled: refreshInvoice,
    onError: (error) =>
      notifyUserError(error, t("billing.failedToSave"), {
        unconfirmedWriteMessage: t("common.networkError"),
      }),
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
  });
  return { update, remove };
};

type LineValuesSchemaOptions = {
  currency: string;
  locale: string;
  invalidNumber: string;
};

const lineValuesSchema = ({
  currency,
  locale,
  invalidNumber,
}: LineValuesSchemaOptions) =>
  v.strictObject({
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
          addIssue({ message: invalidNumber });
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
          addIssue({ message: invalidNumber });
          return NEVER;
        }
        return parsed.value;
      }),
    ),
  });

type ChangedLineOptions = {
  line: InvoiceLine;
  value: { description: string; quantity: string; unitPrice: number };
  isFlatFeeLine: boolean;
};

const changedLineBody = ({
  line,
  value: { description, quantity, unitPrice },
  isFlatFeeLine,
}: ChangedLineOptions) => ({
  ...(description === line.description ? {} : { description }),
  ...(!isFlatFeeLine && quantityText(quantity) !== quantityText(line.quantity)
    ? { quantity }
    : {}),
  ...(!isFlatFeeLine && unitPrice !== line.unitPrice
    ? { unitPriceMinor: unitPrice }
    : {}),
});

export const InvoiceLineEditor = ({
  line,
  readAt,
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
  const stored = {
    description: line.description,
    quantity: formatLocaleDecimalInput({ amount: line.quantity, locale }),
    unitPrice: formatLocaleMinorUnitsInput({
      amountCents: line.unitPrice,
      currency,
      locale,
    }),
  };
  // What the fields hold unless somebody edits them.
  const unedited = useRef<LineValues>(stored);
  const { update, remove } = useInvoiceLineWrites({
    workspaceId,
    invoiceId,
    lineId: line.id,
    onSaved: (typed) => {
      unedited.current = typed;
    },
  });
  const form = useForm(
    schemaFormOptions({
      schema: lineValuesSchema({
        currency,
        locale,
        invalidNumber: t("billing.invalidNumberFormat"),
      }),
      defaultValues: stored,
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        const body = changedLineBody({ line, value, isFlatFeeLine });
        if (Object.keys(body).length === 0) {
          // The same amount written another way, such as 1.50 for 1.5.
          form.reset();
          return;
        }
        await update.mutateAsync({
          workspaceId,
          body,
          readFields: () => form.state.values,
        });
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
  const isBusy = isSubmitting || update.isPending || remove.isPending;
  const block = useInvoiceBlock();
  const isLocked = isBusy || block !== undefined;
  const { description, quantity, unitPrice } = stored;
  useExternalSyncEffect(() => {
    // The form takes newer stored values itself, but only while untouched.
    const newer = { description, quantity, unitPrice };
    const next = takeStoredValues({
      typed: form.state.values,
      unedited: unedited.current,
      stored: newer,
      currency,
      locale,
    });
    unedited.current = newer;
    const keepMeta = { dontUpdateMeta: true };
    form.setFieldValue("description", next.description, keepMeta);
    form.setFieldValue("quantity", next.quantity, keepMeta);
    form.setFieldValue("unitPrice", next.unitPrice, keepMeta);
  }, [currency, description, form, locale, quantity, readAt, unitPrice]);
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
    const rate = formatCurrencyAmount(line.unitPrice, currency);
    return (
      <div className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 border-b px-4 py-3 text-sm last:border-0 sm:grid-cols-[1fr_7rem_9rem_9rem]">
        <p className="col-span-2 sm:col-span-1" dir="auto">
          {line.description}
        </p>
        <p className="tabular-nums sm:text-end">
          <BilledQuantity line={line} />
          <span className="text-muted-foreground sm:hidden"> × {rate}</span>
        </p>
        <p className="hidden text-end tabular-nums sm:block">{rate}</p>
        <p className="text-end tabular-nums">
          {formatCurrencyAmount(line.grossAmount, currency)}
        </p>
      </div>
    );
  }
  return (
    <div className="border-b p-4 last:border-0">
      <Form
        aria-label={line.description}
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
          <p className="self-center text-end text-sm tabular-nums">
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
            <InvoiceConfirm
              cancelLabel={t("common.cancel")}
              confirmLabel={t("billing.invoices.removeLine")}
              description={t(
                line.recordedDescription === null
                  ? "common.cannotBeUndone"
                  : "billing.invoices.removeRecordedLineConsequence",
              )}
              describeFailure={(error) =>
                describeUserError(error, t("errors.actionFailed"))
              }
              onConfirm={async () => {
                await remove.mutateAsync({ workspaceId });
                return "done";
              }}
              title={t("billing.invoices.removeLineTitle", {
                description: line.description,
              })}
              trigger={
                <InvoiceActionButton
                  disabled={isBusy}
                  disabledReason={busyReason}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {t("common.remove")}
                </InvoiceActionButton>
              }
            />
          )}
          {edited && (
            <InvoiceActionButton
              disabled={isBusy}
              disabledReason={busyReason}
              onClick={() =>
                update.mutate(
                  { workspaceId, body: { resetToRecorded: true } },
                  // The recorded values replace unsaved edits too.
                  { onSuccess: () => form.reset() },
                )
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

/** How much was billed, as exactly as the invoice stores it. */
const BilledQuantity = ({
  line,
}: {
  line: Pick<InvoiceLine, "quantity" | "unit">;
}) => {
  const format = useFormatter();
  const quantity = parseDecimalToken(line.quantity, {
    sign: "unsigned",
  }).unwrap("Stored invoice quantity must be a finite non-negative decimal");
  const maximumFractionDigits = INVOICE_LINE_INPUT_LIMITS.quantityScale;
  return line.unit === INVOICE_HOUR_UNIT
    ? formatHours(quantity, maximumFractionDigits)
    : [format.number(quantity, { maximumFractionDigits }), line.unit]
        .filter((part) => part !== null)
        .join(" ");
};
