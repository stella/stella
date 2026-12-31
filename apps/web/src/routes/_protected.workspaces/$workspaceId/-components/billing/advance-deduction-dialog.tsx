import { useId, useState } from "react";

import {
  type DefinedUseQueryResult,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { localeInputText } from "@stll/money";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  invoiceByIdOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";

import {
  advanceBalance,
  type AdvanceDeductionChoice,
  type AdvanceDeductionInput,
  advanceDeductionsOf,
  type CurrentDeduction,
  deductChoiceFor,
  type DeductionAmountProblem,
  deductionChoicesChanged,
  initialDeductionChoices,
} from "./advance-deduction-dialog.logic";

type ListedAdvance = {
  id: string;
  invoiceNumber: string | null;
  invoiceDate: string;
  paidAmount: number;
  deductedAmount: number;
  deductibleAmount: number;
};

type DeductingInvoice = {
  id: string;
  currency: string;
  advanceDeductions: readonly CurrentDeduction[];
  totalAmount: number;
  totals: { grossAmountMinor: number };
};

const CHOICE_LABELS = {
  deduct: "billing.invoices.deduction.deduct",
  skip: "billing.invoices.deduction.skip",
} as const satisfies Record<AdvanceDeductionChoice["type"], TranslationKey>;

const PROBLEM_LABELS = {
  invalid_format: "billing.invalidNumberFormat",
  not_positive: "billing.amountMustBePositive",
  more_than_deductible: "billing.invoices.deduction.amountTooHigh",
} as const satisfies Record<DeductionAmountProblem, TranslationKey>;

export type DeductionDetail<T> = Pick<
  DefinedUseQueryResult<T>,
  "error" | "data" | "fetchStatus" | "isRefetchError" | "refetch"
>;

type AdvanceDeductionDialogProps = {
  grant: BillingReadGrant;
  detail: DeductionDetail<DeductingInvoice>;
  /** The paid advances the read lists as deductible on this draft. */
  advances: readonly ListedAdvance[];
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/**
 * Sets the paid advances a draft final invoice deducts. The update replaces
 * the whole set, so leaving every advance out removes the deductions.
 */
export const AdvanceDeductionDialog = ({
  open,
  onOpenChange,
  ...props
}: AdvanceDeductionDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    <DialogPopup className="max-w-lg">
      {open && (
        <AdvanceDeductionForm
          key={JSON.stringify([props.workspaceId, props.detail.data.id])}
          {...props}
          onClose={() => onOpenChange(false)}
        />
      )}
    </DialogPopup>
  </Dialog>
);

const AdvanceDeductionForm = ({
  grant,
  detail,
  advances,
  workspaceId,
  onClose,
}: Omit<AdvanceDeductionDialogProps, "open" | "onOpenChange"> & {
  onClose: () => void;
}) => {
  const { data: invoice, fetchStatus, isRefetchError, refetch } = detail;
  // A settled PATCH only acknowledges the invoice ID. The complete set
  // needed for its next replacement must come from the detail read.
  const readFailed = isRefetchError || fetchStatus === "paused";
  const ready = !readFailed && fetchStatus === "idle";
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const isMounted = useIsMounted();
  const queryClient = useQueryClient();
  const labelIds = useId();
  const choiceLabelId = `${labelIds}-choice`;
  const amountLabelId = `${labelIds}-amount`;
  // A dialog reopened during a save sees cached deductions until refresh.
  // Only the choices edited in this dialog should survive a new invoice read.
  const initial = initialDeductionChoices({
    advances,
    current: invoice.advanceDeductions,
    currency: invoice.currency,
    locale,
  });
  const [edits, setEdits] = useState(
    () => new Map<string, AdvanceDeductionChoice>(),
  );
  const choices = new Map([...initial, ...edits]);
  const result = advanceDeductionsOf({
    advances,
    choices,
    currency: invoice.currency,
    locale,
  });
  const choose = (advanceId: string, choice: AdvanceDeductionChoice) =>
    setEdits((current) => {
      const next = new Map(current);
      if (deductionChoicesChanged(initial, new Map([[advanceId, choice]]))) {
        next.set(advanceId, choice);
      } else {
        next.delete(advanceId);
      }
      return next;
    });
  const money = (amount: number) =>
    formatCurrencyAmount(amount, invoice.currency);

  const removesUnlisted = invoice.advanceDeductions.some(
    ({ advanceInvoiceId }) => !initial.has(advanceInvoiceId),
  );
  const balance =
    !removesUnlisted && result.type === "ok"
      ? advanceBalance(invoice, result.deductions)
      : null;
  const saveDeductions = resourceMutation({
    mutation: "deductInvoiceAdvances",
    queryClient,
    mutationFn: async (variables: {
      workspaceId: string;
      deductions: readonly AdvanceDeductionInput[];
    }) =>
      await invokeCapability("invoices.update", async (request) =>
        unwrapApiResponse(
          await api
            .invoices({
              workspaceId: toSafeId<"workspace">(variables.workspaceId),
            })({
              invoiceId: toSafeId<"invoice">(invoice.id),
            })
            .patch(
              {
                advanceDeductions: variables.deductions.map((deduction) => ({
                  advanceInvoiceId: toSafeId<"invoice">(
                    deduction.advanceInvoiceId,
                  ),
                  amount: deduction.amount,
                })),
              },
              request,
            ),
        ),
      ),
  });
  const flight = useSharedFlight([
    ...invoicesKeys.byId(workspaceId, invoice.id),
    "deductInvoiceAdvances",
  ]);
  const save = useMutation({
    mutationFn: saveDeductions,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      });
      // A dialog dismissed while the deductions saved leaves the page as it is.
      if (isMounted()) {
        onClose();
      }
    },
  });

  const submitDeductions = async () => {
    if (result.type === "ok" && balance?.kind !== "excess") {
      const submitted = await Result.tryPromise(
        async () =>
          await save.mutateAsync({
            workspaceId,
            deductions: result.deductions,
          }),
      );
      if (submitted.isErr()) {
        notifyUserError(submitted.error.cause, t("billing.failedToSave"), {
          unconfirmedWriteMessage: t("common.networkError"),
        });
      }
    }
  };
  const submission = useBlockingSubmission({
    sharedFlight: flight,
    validate: () => {
      const state = queryClient.getQueryState(
        invoiceByIdOptions(grant, { workspaceId, invoiceId: invoice.id })
          .queryKey,
      );
      return (
        ready &&
        state?.status === "success" &&
        state.fetchStatus === "idle" &&
        !state.isInvalidated &&
        state.data === invoice
      );
    },
    onSubmit: submitDeductions,
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("billing.invoices.deduction.title")}</DialogTitle>
        <DialogDescription>
          {t("billing.invoices.deduction.description", {
            currency: invoice.currency,
          })}
        </DialogDescription>
      </DialogHeader>
      <BlockingFields
        pending={submission.pending}
        dirty={deductionChoicesChanged(initial, choices)}
        onDiscard={() => setEdits(new Map())}
      >
        <span className="sr-only" id={choiceLabelId}>
          {t("billing.invoices.deduction.deductAdvance")}
        </span>
        <span className="sr-only" id={amountLabelId}>
          {t("billing.amount")} ({invoice.currency})
        </span>
        {readFailed && (
          <div className="mx-6 mb-6">
            <QueryViewFeedback
              view={
                fetchStatus !== "idle" || submission.pending
                  ? { type: "pending" }
                  : { type: "error", error: detail.error, retry: refetch }
              }
            />
          </div>
        )}
        {ready && removesUnlisted && (
          <p className="mx-6 mb-6 text-sm" role="alert">
            {t("billing.invoices.deduction.unlisted")}
          </p>
        )}
        {!readFailed && !removesUnlisted && advances.length === 0 && (
          <p className="text-muted-foreground mx-6 mb-6 text-sm">
            {t("billing.invoices.deduction.none")}
          </p>
        )}
        {!readFailed && advances.length > 0 && (
          <ul className="mx-6 mb-6 flex flex-col divide-y rounded-lg border">
            {advances.map((advance) => {
              const numberId = `${labelIds}-${advance.id}`;
              const choice = choices.get(advance.id) ?? { type: "skip" };
              const problem =
                result.type === "invalid" &&
                result.advanceInvoiceId === advance.id
                  ? result.problem
                  : null;
              return (
                <li className="flex flex-col gap-2 px-3 py-2" key={advance.id}>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium" id={numberId}>
                      {advance.invoiceNumber ??
                        t("billing.invoices.statuses.draft")}
                    </span>
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {t("billing.invoices.deduction.advanceMeta", {
                        date: format.dateTime(
                          plainDateEpoch(advance.invoiceDate),
                          MEDIUM_DATE,
                        ),
                        paid: money(advance.paidAmount),
                        deducted: money(advance.deductedAmount),
                      })}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      {...submission.picker(advance.id)}
                      onValueChange={(selected) => {
                        if (submission.pending) {
                          return;
                        }
                        if (selected === "deduct") {
                          choose(
                            advance.id,
                            deductChoiceFor({
                              advance,
                              currency: invoice.currency,
                              locale,
                            }),
                          );
                        } else if (selected === "skip") {
                          choose(advance.id, { type: "skip" });
                        }
                      }}
                      value={choice.type}
                    >
                      <SelectTrigger
                        aria-labelledby={[choiceLabelId, numberId].join(" ")}
                        size="sm"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="deduct">
                          {t(CHOICE_LABELS.deduct)}
                        </SelectItem>
                        <SelectItem value="skip">
                          {t(CHOICE_LABELS.skip)}
                        </SelectItem>
                      </SelectPopup>
                    </Select>
                    {choice.type === "deduct" && (
                      <Input
                        aria-invalid={problem !== null}
                        aria-labelledby={[amountLabelId, numberId].join(" ")}
                        className="w-32"
                        dir="ltr"
                        inputMode="decimal"
                        onChange={(event) =>
                          choose(advance.id, {
                            type: "deduct",
                            input: localeInputText(event.currentTarget),
                          })
                        }
                        value={choice.input}
                      />
                    )}
                  </div>
                  {problem !== null && (
                    <p className="text-destructive text-xs">
                      {t(PROBLEM_LABELS[problem], {
                        amount: money(advance.deductibleAmount),
                      })}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </BlockingFields>
      <DeductionFooter
        advances={advances}
        balance={balance}
        money={money}
        onClose={onClose}
        readFailed={readFailed}
        ready={ready}
        result={result}
        submission={submission}
      />
    </>
  );
};

const DeductionFooter = ({
  advances,
  balance,
  money,
  onClose,
  readFailed,
  ready,
  result,
  submission,
}: {
  advances: readonly ListedAdvance[];
  balance: ReturnType<typeof advanceBalance>;
  money: (amount: number) => string;
  onClose: () => void;
  readFailed: boolean;
  ready: boolean;
  result: ReturnType<typeof advanceDeductionsOf>;
  submission: Pick<
    ReturnType<typeof useBlockingSubmission>,
    "pending" | "submit"
  >;
}) => {
  const t = useTranslations();
  const excess =
    balance?.kind === "excess"
      ? t("billing.invoices.deduction.overTotal", {
          amount: money(balance.amount),
        })
      : null;
  const disabledReason = (() => {
    if (readFailed) {
      return t("common.loadFailed");
    }
    if (ready && !submission.pending && excess !== null) {
      return excess;
    }
    if (!ready || submission.pending || result.type === "ok") {
      return t("common.loading");
    }
    return t(PROBLEM_LABELS[result.problem], {
      amount: money(
        advances.find((advance) => advance.id === result.advanceInvoiceId)
          ?.deductibleAmount ?? 0,
      ),
    });
  })();
  return (
    <>
      {ready && !submission.pending && balance !== null && (
        <p role="status" className="mx-6 mb-4 text-sm tabular-nums">
          {excess ??
            t("billing.invoices.deduction.projected", {
              amount: money(balance.amount),
            })}
        </p>
      )}
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={submission.pending}
              disabledReason={t("common.loading")}
              onClick={onClose}
              size="sm"
              variant="outline"
            >
              {t("common.cancel")}
            </Button>
          }
          main={
            <Button
              disabled={
                !ready ||
                result.type !== "ok" ||
                excess !== null ||
                submission.pending
              }
              disabledReason={disabledReason}
              loading={submission.pending}
              onClick={submission.submit}
              size="sm"
            >
              {t("billing.invoices.deduction.save")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};
