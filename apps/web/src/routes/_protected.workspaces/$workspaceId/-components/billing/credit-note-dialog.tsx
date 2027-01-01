import { useId, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { INVOICE_LINE_CREDIT_TYPES } from "@stll/api-contract";
import { EMPTY_LOCALE_INPUT_TEXT, localeInputText } from "@stll/money";
import { Button } from "@stll/ui/button";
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
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import {
  InvoiceActionButton,
  InvoiceBlockNotice,
} from "@/features/billing/invoice-transition";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { readOrganizationToday } from "@/lib/organization/organization-today";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";

import {
  canCreditInFull,
  choiceFor,
  type CreditableLine,
  type CreditAmountProblem,
  type CreditLineInput,
  creditLinesOf,
  isCreditableLine,
  type LineCreditChoice,
  lineNetLimit,
  NO_LINE_CREDIT,
} from "./credit-note-dialog.logic";

/** The draft a dialog opens once it is created. */
type CreatedInvoice = { id: string };

type CreateInvoiceBody = Parameters<ReturnType<typeof api.invoices>["put"]>[0];

type CreditedInvoice = {
  id: string;
  currency: string;
  lines: readonly (CreditableLine & { description: string })[];
};

const CHOICE_LABELS = {
  full: "billing.invoices.credit.full",
  amount: "billing.invoices.credit.amount",
  none: "billing.invoices.credit.none",
} as const satisfies Record<LineCreditChoice["type"], TranslationKey>;

const PROBLEM_LABELS = {
  invalid_format: "billing.invalidNumberFormat",
  not_positive: "billing.amountMustBePositive",
  more_than_line: "billing.invoices.credit.amountTooHigh",
} as const satisfies Record<CreditAmountProblem, TranslationKey>;

const creditNoteKey = (workspaceId: string, invoiceId: string) => [
  ...invoicesKeys.byId(workspaceId, invoiceId),
  "createCreditNote",
];

type CreditNoteDialogProps = {
  invoice: CreditedInvoice;
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/**
 * Starts a draft credit note for an issued invoice: each line credited in
 * full, by an amount, or not at all. The draft opens for review; issuing it
 * makes the work its full lines billed billable again.
 */
export const CreditNoteDialog = ({
  open,
  onOpenChange,
  ...props
}: CreditNoteDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    <DialogPopup className="max-w-lg">
      {open && (
        <CreditNoteForm
          key={JSON.stringify([props.workspaceId, props.invoice.id])}
          {...props}
          onClose={() => onOpenChange(false)}
        />
      )}
    </DialogPopup>
  </Dialog>
);

const CreditNoteForm = ({
  invoice,
  workspaceId,
  onClose,
}: {
  invoice: CreditNoteDialogProps["invoice"];
  workspaceId: CreditNoteDialogProps["workspaceId"];
  onClose: () => void;
}) => {
  const creditKey = creditNoteKey(workspaceId, invoice.id);
  const flight = useSharedFlight(creditKey);
  const submit = useIdempotentSubmit(creditKey);
  const t = useTranslations();
  const locale = useFormattingLocale();
  const navigate = useNavigate();
  const user = useAuthenticatedUser();
  const isMounted = useIsMounted();
  // Each line's controls are named by their action and the line they act on.
  const labelIds = useId();
  const creditLabelId = `${labelIds}-credit`;
  const amountLabelId = `${labelIds}-amount`;
  const queryClient = useQueryClient();
  const [choices, setChoices] = useState<ReadonlyMap<string, LineCreditChoice>>(
    new Map(),
  );
  const lines = invoice.lines.filter(isCreditableLine);
  const result = creditLinesOf({
    lines,
    choices,
    currency: invoice.currency,
    locale,
  });
  const choose = (lineId: string, choice: LineCreditChoice) =>
    setChoices((current) => new Map(current).set(lineId, choice));

  const createCreditNote = resourceMutation({
    mutation: "createCreditNote",
    queryClient,
    mutationFn: async (variables: {
      workspaceId: string;
      creditLines: readonly CreditLineInput[];
    }): Promise<CreatedInvoice> => {
      const today = await readOrganizationToday(queryClient, {
        organizationId: user.activeOrganizationId,
        userId: user.id,
      });
      const body = {
        documentType: "credit_note",
        originalInvoiceId: toSafeId<"invoice">(invoice.id),
        currency: invoice.currency,
        timeEntryIds: [],
        creditLines: variables.creditLines.map((line) => ({
          ...line,
          lineId: toSafeId<"invoiceLine">(line.lineId),
        })),
      } satisfies Omit<CreateInvoiceBody, "invoiceDate">;
      return unwrapApiResponse(
        await submit.runDated({
          operation: `invoices.${workspaceId}.credit.${invoice.id}`,
          day: { type: "automatic", today },
          body,
          send: async (payload, replay) =>
            await invokeCapability("invoices.create", async (request) =>
              api
                .invoices({
                  workspaceId: toSafeId<"workspace">(variables.workspaceId),
                })
                .put(
                  { ...payload, invoiceDate: replay.day },
                  {
                    ...request,
                    headers: {
                      "Idempotency-Key": replay.headers["Idempotency-Key"],
                      ...request.headers,
                    },
                  },
                ),
            ),
        }),
      );
    },
  });
  const create = useMutation({
    mutationFn: createCreditNote,
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      });
      // A dialog dismissed while the draft was created leaves the page as it is.
      if (!isMounted()) {
        return;
      }
      onClose();
      await navigate({
        to: "/workspaces/$workspaceId/invoices/$invoiceId",
        params: { workspaceId, invoiceId: created.id },
      });
    },
  });

  const submitCredit = async () => {
    if (result.type === "ok") {
      const submitted = await Result.tryPromise(
        async () =>
          await create.mutateAsync({
            workspaceId,
            creditLines: result.creditLines,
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
    onSubmit: submitCredit,
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("billing.invoices.issueCreditNote")}</DialogTitle>
        <DialogDescription>
          {t("billing.invoices.credit.description")}
        </DialogDescription>
      </DialogHeader>
      <BlockingFields
        pending={submission.pending}
        dirty={choices.size > 0}
        onDiscard={() => setChoices(new Map())}
      >
        <span className="sr-only" id={creditLabelId}>
          {t("billing.invoices.issueCreditNote")}
        </span>
        <span className="sr-only" id={amountLabelId}>
          {t("billing.amount")} ({invoice.currency})
        </span>
        <ul className="mx-6 mb-6 flex flex-col divide-y rounded-lg border">
          {lines.map((line) => {
            const descriptionId = `${labelIds}-${line.id}`;
            const creditLabelledBy = [creditLabelId, descriptionId].join(" ");
            const amountLabelledBy = [amountLabelId, descriptionId].join(" ");
            const choice = choiceFor(choices, line);
            const problem =
              result.type === "invalid" && result.lineId === line.id
                ? result.problem
                : null;
            return (
              <li className="flex flex-col gap-2 px-3 py-2" key={line.id}>
                <div className="flex items-start justify-between gap-3">
                  <span
                    className="min-w-0 text-sm wrap-break-word"
                    dir="auto"
                    id={descriptionId}
                  >
                    {line.description}
                  </span>
                  <span className="text-muted-foreground shrink-0 text-sm tabular-nums">
                    {formatCurrencyAmount(line.netAmount, invoice.currency)}
                  </span>
                </div>
                {!canCreditInFull(line) && (
                  <p className="text-muted-foreground text-xs">
                    {t("billing.invoices.credit.unreservedNet", {
                      amount: formatCurrencyAmount(
                        lineNetLimit(line),
                        invoice.currency,
                      ),
                    })}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    {...submission.picker(line.id)}
                    onValueChange={(selected) => {
                      if (submission.pending) {
                        return;
                      }
                      if (selected === NO_LINE_CREDIT) {
                        choose(line.id, { type: NO_LINE_CREDIT });
                        return;
                      }
                      const type = INVOICE_LINE_CREDIT_TYPES.find(
                        (candidate) => candidate === selected,
                      );
                      if (type === "amount") {
                        choose(line.id, {
                          type,
                          input: EMPTY_LOCALE_INPUT_TEXT,
                        });
                      } else if (type !== undefined) {
                        choose(line.id, { type });
                      }
                    }}
                    value={choice.type}
                  >
                    <SelectTrigger aria-labelledby={creditLabelledBy} size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {INVOICE_LINE_CREDIT_TYPES.filter(
                        (type) => type !== "full" || canCreditInFull(line),
                      ).map((type) => (
                        <SelectItem key={type} value={type}>
                          {t(CHOICE_LABELS[type])}
                        </SelectItem>
                      ))}
                      <SelectItem value={NO_LINE_CREDIT}>
                        {t(CHOICE_LABELS[NO_LINE_CREDIT])}
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                  {choice.type === "amount" && (
                    <Input
                      aria-invalid={problem !== null}
                      aria-labelledby={amountLabelledBy}
                      className="w-32"
                      dir="ltr"
                      inputMode="decimal"
                      onChange={(event) =>
                        choose(line.id, {
                          type: "amount",
                          input: localeInputText(event.currentTarget),
                        })
                      }
                      value={choice.input}
                    />
                  )}
                </div>
                {problem !== null &&
                  choice.type === "amount" &&
                  choice.input !== "" && (
                    <p className="text-destructive text-xs">
                      {t(PROBLEM_LABELS[problem], {
                        amount: formatCurrencyAmount(
                          lineNetLimit(line),
                          invoice.currency,
                        ),
                      })}
                    </p>
                  )}
              </li>
            );
          })}
        </ul>
      </BlockingFields>
      <InvoiceBlockNotice />
      <DialogFooter>
        <Button
          disabled={submission.pending}
          disabledReason={t("common.loading")}
          onClick={onClose}
          size="sm"
          variant="ghost"
        >
          {t("common.cancel")}
        </Button>
        <InvoiceActionButton
          disabled={result.type !== "ok" || submission.pending}
          disabledReason={
            submission.pending
              ? t("common.loading")
              : t("billing.invoices.credit.chooseLine")
          }
          loading={submission.pending}
          onClick={submission.submit}
          size="sm"
        >
          {t("billing.invoices.credit.create")}
        </InvoiceActionButton>
      </DialogFooter>
    </>
  );
};
