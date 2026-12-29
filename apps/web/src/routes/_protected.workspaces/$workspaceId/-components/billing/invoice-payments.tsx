import { useId, useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import {
  INVOICE_PAYMENT_INPUT_LIMITS,
  INVOICE_PAYMENT_METHODS,
  type InvoicePaymentMethod,
} from "@stll/api-contract";
import {
  invoicePaymentRemainder,
  invoicePaymentReversal,
  invoiceRefundReversal,
} from "@stll/invoicing/payment-amounts";
import { localeInputText, parseLocaleMinorUnits } from "@stll/money";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { PlusIcon, XCircleIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { majorUnitInput } from "@/components/billing/amount-input.logic";
import { BillingCard } from "@/components/billing/billing-card.pending";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { OrganizationTodayGate } from "@/components/organization-today-gate";
import {
  InvoiceActionButton,
  InvoiceBlockNotice,
  InvoiceConfirm,
  useInvoiceBlock,
} from "@/features/billing/invoice-transition";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { allInvoicesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";
import type { invoiceByIdOptions } from "@/lib/workspaces/queries/invoices";
import {
  canRecordInvoicePayment,
  checkPaymentAmount,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-payments.logic";

type InvoiceDetail = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoiceByIdOptions>["queryFn"]>>
>;

const DEFAULT_PAYMENT_METHOD: InvoicePaymentMethod = "bank_transfer";

const useInvalidateInvoices = () => {
  const queryClient = useQueryClient();
  return () =>
    detached(
      queryClient.invalidateQueries({ queryKey: allInvoicesQueryRoot() }),
      "invoice-payments.invalidate",
    );
};

type InvoicePaymentsSectionProps = {
  workspaceId: string;
  invoiceId: string;
  invoice: Pick<
    InvoiceDetail,
    | "currency"
    | "payments"
    | "settlement"
    | "creditNotes"
    | "totalAmount"
    | "refundedAmount"
    | "deductedBy"
    | "paidAmount"
    | "outstandingAmount"
    | "status"
    | "documentType"
    | "refundLimit"
  >;
  canUpdate: boolean;
  /** Null while the page's main button already records one. */
  onRecord: (() => void) | null;
};

// Preview the same live advance uses as voidInvoicePayment. A reverted
// invoice still holds its deduction, only a void one releases it.
const advanceInUse = ({
  documentType,
  deductedBy,
}: InvoicePaymentsSectionProps["invoice"]) => {
  if (documentType !== "advance") {
    return 0;
  }
  if (deductedBy.type === "overflow") {
    return null;
  }
  let used = 0;
  for (const row of deductedBy.rows) {
    if (row.status !== "void") {
      used += row.amount;
    }
  }
  return Number.isSafeInteger(used) ? used : null;
};

// Only project a receipt from a complete, matching invoice snapshot.
// The server still decides whether the selected payment can be voided.
const canPreviewVoid = ({
  invoiceId,
  invoice,
}: Pick<InvoicePaymentsSectionProps, "invoiceId" | "invoice">) => {
  if (
    invoice.documentType === "advance" ||
    invoice.refundedAmount !== 0 ||
    !Number.isSafeInteger(invoice.totalAmount) ||
    !Number.isSafeInteger(invoice.paidAmount) ||
    invoice.creditNotes.type !== "complete" ||
    (invoice.status !== "paid" &&
      invoice.status !== "sent" &&
      invoice.status !== "finalized") ||
    (invoice.status === "paid" && invoice.outstandingAmount !== 0)
  ) {
    return false;
  }
  if (invoice.documentType === "credit_note") {
    return (
      invoice.totalAmount < 0 &&
      Number.isSafeInteger(invoice.outstandingAmount) &&
      invoice.creditNotes.rows.length === 0 &&
      (invoice.status === "paid"
        ? invoice.settlement.kind === "paid"
        : invoice.settlement.kind === "open" &&
          invoice.outstandingAmount > 0) &&
      matchingPayments({ invoiceId, invoice })
    );
  }
  if (invoice.totalAmount <= 0) {
    return false;
  }
  const excess =
    invoice.settlement.kind === "overpaid"
      ? invoice.settlement.refundAmount
      : 0;
  const payable = invoice.paidAmount - excess + invoice.outstandingAmount;
  if (
    !Number.isSafeInteger(payable) ||
    payable < 0 ||
    payable > invoice.totalAmount
  ) {
    return false;
  }
  // An excess may come from receipts alone. A reduction in what the
  // invoice covers must agree with the presence of an issued credit.
  let credited = false;
  for (const note of invoice.creditNotes.rows) {
    if (note.refundedAmount !== 0 || note.status === "paid") {
      return false;
    }
    if (note.status === "sent" || note.status === "finalized") {
      credited = true;
    }
  }
  if (credited !== payable < invoice.totalAmount) {
    return false;
  }
  return matchingPayments({ invoiceId, invoice });
};

const matchingPayments = ({
  invoiceId,
  invoice,
}: Pick<InvoicePaymentsSectionProps, "invoiceId" | "invoice">) => {
  const seen = new Set<string>();
  let total = 0;
  for (const payment of invoice.payments) {
    if (
      payment.invoiceId !== invoiceId ||
      seen.has(payment.id) ||
      !Number.isSafeInteger(payment.amount) ||
      payment.amount <= 0
    ) {
      return false;
    }
    seen.add(payment.id);
    if (payment.voidedAt === null) {
      total += payment.amount;
    }
  }
  return total === invoice.paidAmount;
};

/** The invoice's payments, newest last, with void and record actions. */
export const InvoicePaymentsSection = ({
  workspaceId,
  invoiceId,
  invoice,
  canUpdate,
  onRecord,
}: InvoicePaymentsSectionProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const invalidate = useInvalidateInvoices();
  const refund = invoice.documentType === "credit_note";
  const used = advanceInUse(invoice);
  const previewVoid = canUpdate && canPreviewVoid({ invoiceId, invoice });
  const review = (amount: number) => {
    if (invoice.refundedAmount > 0) {
      return t("billing.refunds.voidFirst");
    }
    if (invoice.documentType === "advance" && used !== null) {
      const after = invoicePaymentRemainder({
        available: invoice.paidAmount,
        amount,
      });
      if (after !== null && after < used) {
        return t("billing.invoices.deduction.advanceDeducted");
      }
    }
    return null;
  };
  const voidMutation = useMutation({
    mutationFn: async (paymentId: string) =>
      unwrapApiResponse(
        await invokeCapability("invoices.payments.void", async (request) =>
          api
            .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              invoiceId: toSafeId<"invoice">(invoiceId),
            })
            .payments({ paymentId: toSafeId<"invoicePayment">(paymentId) })
            .void.post({}, request),
        ),
      ),
    // A void can commit even if the response never reaches the browser.
    onSettled: invalidate,
  });

  return (
    <BillingCard
      aside={
        <>
          {invoice.paidAmount > 0 && (
            <span>
              {t(
                refund
                  ? "billing.refunds.summary"
                  : "billing.invoices.payments.paidAmount",
                {
                  amount: formatCurrencyAmount(
                    invoice.paidAmount,
                    invoice.currency,
                  ),
                },
              )}
            </span>
          )}
          {onRecord !== null &&
            canUpdate &&
            canRecordInvoicePayment(invoice) && (
              <InvoiceActionButton
                onClick={onRecord}
                size="sm"
                variant="outline"
              >
                <PlusIcon className="size-3.5" />
                {t(
                  refund
                    ? "billing.refunds.record"
                    : "billing.invoices.payments.record",
                )}
              </InvoiceActionButton>
            )}
        </>
      }
      title={t(
        refund ? "billing.refunds.title" : "billing.invoices.payments.title",
      )}
    >
      <ul className="divide-y">
        {invoice.payments.map((payment, index) => {
          const voided = payment.voidedAt !== null;
          const paid = formatCurrencyAmount(payment.amount, invoice.currency);
          const reason = canUpdate && !voided ? review(payment.amount) : null;
          const projected =
            previewVoid && !refund && !voided
              ? invoicePaymentReversal({
                  paidAmount: invoice.paidAmount,
                  outstandingAmount: invoice.outstandingAmount,
                  settlement: invoice.settlement,
                  amount: payment.amount,
                })
              : null;
          const reversal =
            previewVoid && refund && !voided
              ? invoiceRefundReversal({
                  totalAmount: Math.abs(invoice.totalAmount),
                  recordedAmount: invoice.paidAmount,
                  amount: payment.amount,
                })
              : null;
          const details = (
            <>
              {payment.evidence === "settlement" && (
                <>{t("billing.invoices.payments.legacySettlement")} · </>
              )}
              {payment.evidence === "recorded"
                ? [
                    format.dateTime(
                      plainDateEpoch(payment.paidOn),
                      MEDIUM_DATE,
                    ),
                    t(`billing.invoices.payments.methods.${payment.method}`),
                  ].join(" · ")
                : t("billing.invoices.payments.unverified")}
            </>
          );
          return (
            <li
              className={cn(
                "flex items-center gap-3 px-4 py-3 text-sm",
                voided && "text-muted-foreground",
              )}
              key={payment.id}
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="tabular-nums">
                  {canUpdate && <bdi>#{index + 1} · </bdi>}
                  {details}
                  {voided && <> · {t("billing.invoices.payments.voided")}</>}
                </span>
                {payment.reference !== null && (
                  <TruncatedText
                    className="text-muted-foreground text-xs"
                    dir="auto"
                  >
                    {payment.reference}
                  </TruncatedText>
                )}
                {reason !== null && (
                  <span className="text-muted-foreground text-xs">
                    {reason}
                  </span>
                )}
              </div>
              <span className="shrink-0 font-medium tabular-nums">
                {voided ? <s>{paid}</s> : paid}
              </span>
              {canUpdate && !voided && reason === null && (
                <InvoiceConfirm
                  cancelLabel={t("common.cancel")}
                  confirmLabel={t(
                    refund
                      ? "billing.refunds.void"
                      : "billing.invoices.payments.void",
                  )}
                  description={
                    <>
                      <span className="block">
                        <bdi>#{index + 1}</bdi> · {details}
                      </span>
                      {payment.reference !== null && (
                        <bdi className="block wrap-anywhere">
                          {payment.reference}
                        </bdi>
                      )}
                      {projected && (
                        <span className="block">
                          {t("billing.invoices.payments.voidPreview", {
                            balance:
                              projected.excessAmount > 0
                                ? t("billing.invoices.payments.refundAmount", {
                                    amount: formatCurrencyAmount(
                                      projected.excessAmount,
                                      invoice.currency,
                                    ),
                                  })
                                : t(
                                    "billing.invoices.payments.outstandingAmount",
                                    {
                                      amount: formatCurrencyAmount(
                                        projected.outstandingAmount,
                                        invoice.currency,
                                      ),
                                    },
                                  ),
                          })}
                        </span>
                      )}
                      {reversal &&
                        reversal.unrecordedAmount - payment.amount ===
                          invoice.outstandingAmount && (
                          <span className="block">
                            {t("billing.refunds.voidPreview", {
                              amount: formatCurrencyAmount(
                                reversal.recordedAmount,
                                invoice.currency,
                              ),
                            })}
                          </span>
                        )}
                      {used === null && (
                        <span className="block">
                          {t("billing.invoices.deduction.checkOnVoid")}
                        </span>
                      )}
                      {t(
                        refund
                          ? "billing.refunds.confirmVoid"
                          : "billing.invoices.payments.confirmVoid",
                      )}
                    </>
                  }
                  describeFailure={(error) =>
                    describeUserError(error, t("common.somethingWentWrong"))
                  }
                  onConfirm={async () => {
                    await voidMutation.mutateAsync(payment.id);
                    return "done";
                  }}
                  title={t(
                    refund
                      ? "billing.refunds.voidTitle"
                      : "billing.invoices.payments.voidTitle",
                    {
                      amount: paid,
                    },
                  )}
                  trigger={
                    <InvoiceActionButton
                      aria-label={t(
                        refund
                          ? "billing.refunds.void"
                          : "billing.invoices.payments.void",
                      )}
                      className="size-6"
                      size="icon"
                      variant="ghost"
                    >
                      <XCircleIcon className="text-muted-foreground size-3.5" />
                    </InvoiceActionButton>
                  }
                />
              )}
            </li>
          );
        })}
      </ul>
    </BillingCard>
  );
};

type RecordPaymentDialogProps = {
  invoiceDate: string;
  workspaceId: string;
  invoiceId: string;
  currency: string;
  kind: "payment" | "refund";
  outstandingAmount: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

const recordPaymentKey = (workspaceId: string, invoiceId: string) => [
  ...invoicesKeys.byId(workspaceId, invoiceId),
  "recordPayment",
];

export const RecordPaymentDialog = ({
  open,
  onOpenChange,
  ...form
}: RecordPaymentDialogProps) => {
  const t = useTranslations();
  const { id, activeOrganizationId } = useAuthenticatedUser();
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="max-w-md">
        {open && (
          <>
            {/* Outside the gate: the dialog has its name while it waits. */}
            <div className="px-4 pt-4">
              <DialogTitle size="sm">
                {t(
                  form.kind === "refund"
                    ? "billing.refunds.record"
                    : "billing.invoices.payments.record",
                )}
              </DialogTitle>
            </div>
            <OrganizationTodayGate>
              {(today) => (
                <RecordPaymentForm
                  key={JSON.stringify([
                    id,
                    activeOrganizationId,
                    form.workspaceId,
                    form.invoiceId,
                  ])}
                  invoice={form}
                  today={today}
                  onClose={() => onOpenChange(false)}
                />
              )}
            </OrganizationTodayGate>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
};

type UndatedPayment = {
  amount: number;
  method: InvoicePaymentMethod;
  reference: string;
};

const undatedPayment = ({ amount, method, reference }: UndatedPayment) => ({
  amount,
  method,
  reference: reference === "" ? null : reference,
});

const PaymentRemainder = ({
  invoice: { currency, kind, outstandingAmount },
  amount,
}: {
  invoice: Pick<
    RecordPaymentDialogProps,
    "currency" | "kind" | "outstandingAmount"
  >;
  amount: number;
}) => {
  const t = useTranslations();
  const remaining = invoicePaymentRemainder({
    available: outstandingAmount,
    amount,
  });
  if (remaining === null) {
    return null;
  }
  return (
    <p role="status" className="text-muted-foreground text-sm tabular-nums">
      {t(
        kind === "refund"
          ? "billing.refunds.remainingAfter"
          : "billing.invoices.payments.remainingAfter",
        { amount: formatCurrencyAmount(remaining, currency) },
      )}
    </p>
  );
};

type RecordPaymentFormProps = {
  invoice: Omit<RecordPaymentDialogProps, "open" | "onOpenChange">;
  today: string;
  onClose: () => void;
};

const usePaymentFields = ({
  invoice,
  today,
  operation,
  submit,
}: Pick<RecordPaymentFormProps, "invoice" | "today"> & {
  operation: string;
  submit: ReturnType<typeof useIdempotentSubmit>;
}) => {
  const { currency, outstandingAmount, kind } = invoice;
  const refund = kind === "refund";
  const t = useTranslations();
  const locale = useFormattingLocale();
  const minDate = refund ? invoice.invoiceDate : undefined;
  const paymentDay = (paidOn: string | null) =>
    paidOn === null
      ? ({ type: "automatic", today } as const)
      : ({ type: "picked", day: paidOn } as const);

  const schema = v.pipe(
    v.strictObject({
      amountInputValue: v.string(),
      // Null until a date is picked: the payment is dated automatically.
      paidOn: v.nullable(v.pipe(v.string(), v.isoDate())),
      method: v.picklist(INVOICE_PAYMENT_METHODS),
      reference: v.pipe(
        v.string(),
        v.trim(),
        v.maxLength(INVOICE_PAYMENT_INPUT_LIMITS.referenceMaxChars),
      ),
    }),
    // The amount is typed in major units of the invoice's own currency.
    v.rawTransform(({ addIssue, dataset, NEVER }) => {
      const { amountInputValue, ...rest } = dataset.value;
      const day = paymentDay(rest.paidOn);
      const replay = (amount: number) =>
        submit.sentDay({
          operation,
          body: undatedPayment({ ...rest, amount }),
          day,
        });
      const check = checkPaymentAmount({
        input: amountInputValue,
        currency,
        outstandingAmount,
        isRetry: (amount) => replay(amount) !== null,
        locale,
      });
      if (check.type !== "ok") {
        addIssue({
          message: {
            invalid_format: t("billing.invalidNumberFormat"),
            more_than_outstanding: t(
              refund
                ? "billing.invoices.credit.amountTooHigh"
                : "billing.invoices.payments.amountTooHigh",
              {
                amount: formatCurrencyAmount(outstandingAmount, currency),
              },
            ),
            not_positive: t("billing.amountMustBePositive"),
          }[check.type],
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
      }
      const sentDay = replay(check.amount);
      const selected = rest.paidOn ?? today;
      if (
        sentDay === null &&
        (selected > today || (minDate !== undefined && selected < minDate))
      ) {
        addIssue({
          message:
            selected > today
              ? t("billing.quickEntry.futureDate")
              : t("billing.refunds.unavailable"),
          path: [
            {
              type: "object",
              origin: "value",
              input: dataset.value,
              key: "paidOn",
              value: rest.paidOn,
            },
          ],
        });
        return NEVER;
      }
      return { ...rest, amount: check.amount, sentDay };
    }),
  );

  return { schema, minDate, paymentDay };
};

const RecordPaymentForm = ({
  invoice,
  today,
  onClose,
}: RecordPaymentFormProps) => {
  const { workspaceId, invoiceId, currency, outstandingAmount, kind } = invoice;
  const paymentKey = recordPaymentKey(workspaceId, invoiceId);
  const flight = useSharedFlight(paymentKey);
  const submit = useIdempotentSubmit(paymentKey);
  const t = useTranslations();
  const locale = useFormattingLocale();
  const invalidate = useInvalidateInvoices();
  const refund = kind === "refund";
  const paidOnLabelId = useId();
  const isMounted = useIsMounted();
  const operation = `invoices.${workspaceId}.${invoiceId}.payments.create`;
  const [attempted, setAttempted] = useState(false);
  const { schema, minDate, paymentDay } = usePaymentFields({
    invoice,
    today,
    operation,
    submit,
  });

  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: {
        amountInputValue: majorUnitInput(outstandingAmount, currency, locale),
        paidOn: null,
        method: DEFAULT_PAYMENT_METHOD,
        reference: "",
      },
      onSubmit: async ({ value }) => {
        setAttempted(true);
        const response = await submit.runDated({
          operation,
          day: paymentDay(value.paidOn),
          body: undatedPayment(value),
          send: async (body, replay) =>
            await invokeCapability(
              "invoices.payments.create",
              async (request) =>
                api
                  .invoices({
                    workspaceId: toSafeId<"workspace">(workspaceId),
                  })({ invoiceId: toSafeId<"invoice">(invoiceId) })
                  .payments.post(
                    { ...body, paidOn: replay.day },
                    {
                      ...request,
                      fetch: { headers: replay.headers },
                    },
                  ),
            ),
        });
        invalidate();
        if (response.error) {
          notifyUserError(
            toAPIError(response.error),
            t("billing.failedToSave"),
            {
              unconfirmedWriteMessage: t(
                refund
                  ? "billing.refunds.unconfirmed"
                  : "billing.invoices.payments.unconfirmed",
              ),
            },
          );
          return;
        }
        if (isMounted()) {
          onClose();
        }
      },
    }),
  );

  // The date shown is the date sent: a repeated payment keeps its first day.
  const values = useSelector(form.store, (state) => state.values);
  const payment = v.safeParse(schema, values);
  const sentDay = payment.success ? payment.output.sentDay : null;
  // A retry can already be reflected in the current balance, even after
  // reopening the form. Never preview a second deduction for it.
  const fresh = !attempted && sentDay === null;

  const { formErrors, dirty, isSubmitting } = useSelector(form.store, (s) => ({
    isSubmitting: s.isSubmitting,
    formErrors: toFormErrors(s.fieldMeta),
    dirty: !s.isDefaultValue,
  }));

  const block = useInvoiceBlock();
  const submitPayment = async () => {
    if (block !== undefined) {
      return;
    }
    const result = await Result.tryPromise({
      try: async () => await form.handleSubmit(),
      catch: (cause) => cause,
    });
    if (result.isErr()) {
      notifyUserError(result.error, t("billing.failedToSave"));
    }
  };

  const submission = useBlockingSubmission({
    sharedFlight: flight,
    onSubmit: submitPayment,
    busy: isSubmitting,
  });
  return (
    <div className="p-4">
      <Form
        dirty={dirty}
        errors={formErrors}
        onDiscard={() => form.reset()}
        aria-busy={submission.pending}
        onSubmit={submission.submit}
      >
        <BlockingFields pending={submission.pending}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <form.Field name="amountInputValue">
              {(field) => (
                <Field className="flex-1" name={field.name}>
                  <FieldLabel>
                    {t("billing.amount")} ({currency})
                  </FieldLabel>
                  <Input
                    dir="ltr"
                    inputMode="decimal"
                    onBlur={() => {
                      field.handleBlur();
                      const amount = parseLocaleMinorUnits({
                        amount: field.state.value,
                        currency,
                        locale,
                      });
                      if (amount.isOk() && amount.value > 0) {
                        field.handleChange(
                          majorUnitInput(amount.value, currency, locale),
                        );
                      }
                    }}
                    onChange={(event) =>
                      field.handleChange(localeInputText(event.currentTarget))
                    }
                    value={field.state.value}
                  />
                  {fresh &&
                    payment.success &&
                    !submission.pending &&
                    (refund && (payment.output.paidOn ?? today) < today ? (
                      <p
                        role="status"
                        className="text-muted-foreground text-sm"
                      >
                        {t("billing.refunds.historical")}
                      </p>
                    ) : (
                      <PaymentRemainder
                        invoice={invoice}
                        amount={payment.output.amount}
                      />
                    ))}
                  <FieldError />
                </Field>
              )}
            </form.Field>
            <form.Field name="paidOn">
              {(field) => (
                <Field className="flex-1" name={field.name}>
                  <FieldLabel id={paidOnLabelId}>
                    {t(
                      refund
                        ? "billing.refunds.date"
                        : "billing.invoices.payments.paidOn",
                    )}
                  </FieldLabel>
                  <DatePickerPopover
                    day="organization"
                    minDate={minDate}
                    maxDate={today}
                    {...submission.picker(field.name)}
                    labelledBy={paidOnLabelId}
                    onChange={(value) => {
                      if (!submission.pending) {
                        field.handleChange(value ?? "");
                      }
                    }}
                    value={field.state.value ?? sentDay ?? today}
                    yearlessDate="latest"
                    variant="field"
                  />
                  <FieldError />
                </Field>
              )}
            </form.Field>
          </div>
          <form.Field name="method">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel>{t("billing.invoices.payments.method")}</FieldLabel>
                <Select
                  {...submission.picker(field.name)}
                  onValueChange={(value) => {
                    if (!submission.pending && value) {
                      field.handleChange(value);
                    }
                  }}
                  value={field.state.value}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {INVOICE_PAYMENT_METHODS.map((method) => (
                      <SelectItem key={method} value={method}>
                        {t(`billing.invoices.payments.methods.${method}`)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            )}
          </form.Field>
          <form.Field name="reference">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel>{t("common.reference")}</FieldLabel>
                <Input
                  maxLength={INVOICE_PAYMENT_INPUT_LIMITS.referenceMaxChars}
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
        </BlockingFields>
        <InvoiceBlockNotice />
        <DialogFooter>
          <Button
            disabled={submission.pending}
            disabledReason={t("common.loading")}
            onClick={onClose}
            type="button"
            variant="ghost"
          >
            {t("common.cancel")}
          </Button>
          <InvoiceActionButton loading={submission.pending} type="submit">
            {t(
              refund
                ? "billing.refunds.record"
                : "billing.invoices.payments.record",
            )}
          </InvoiceActionButton>
        </DialogFooter>
      </Form>
    </div>
  );
};
