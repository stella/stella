import { useRef, useState } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryKey, UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { INVOICE_DUE_DAY_PRESETS, INVOICE_LANGUAGES } from "@stll/api-contract";
import type { InvoiceLanguage } from "@stll/api-contract";
import {
  INVOICED_WORK,
  type InvoicedWorkCode,
  type InvoiceIssueBlocker,
} from "@stll/api-contract/billing";
import {
  IDEMPOTENCY_IN_PROGRESS_CODE,
  parseApiErrorValue,
} from "@stll/api-contract/error";
import type { SafeErrorBody } from "@stll/api-contract/handler-refusal";
import { uuidSchema } from "@stll/api-contract/uuid";
import type { InvoiceTotals, VatTreatment } from "@stll/invoicing";
import { displayLanguageName } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useMountEffect } from "@stll/ui/effects";
import { focusDateDraft } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CircleCheckIcon,
  InfoIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { StepProgress } from "@stll/ui/step-progress";
import { Switch } from "@stll/ui/switch";
import { Table, TableBody, TableCell, TableRow } from "@stll/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import {
  BillingCard,
  BillingCardBody,
} from "@/components/billing/billing-card.pending";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { useInvoiceNote } from "@/components/billing/invoice-ai-note";
import { InvoicePdfDownloadButton } from "@/components/billing/invoice-pdf-download-button";
import { onSingleClick } from "@/components/billing/single-click";
import { useListDate } from "@/components/billing/use-list-date";
import { ContactReadError } from "@/components/contact-read-error";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { EmptyScreenShell } from "@/components/empty-screen";
import { InvoicesPreview } from "@/components/empty-screen-scenes";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { InvoiceDraftPayment } from "@/features/billing/invoice-draft-payment";
import { InvoiceTransitionButton } from "@/features/billing/invoice-transition";
import { useInvoicePaymentInstruction } from "@/features/billing/use-invoice-payment-instruction";
import { useTimekeeperName } from "@/features/time-review/use-timekeeper-name";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import {
  APIError,
  type ApiResponse,
  unwrapApiResponse,
} from "@/lib/errors/api";
import {
  INVOICE_ISSUE_ERROR_KEYS,
  invoiceIssueFixOf,
} from "@/lib/errors/invoice-issue";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type {
  BillingReadGrant,
  InvoicePrefillGrant,
} from "@/lib/organization/permissions/permission-grant";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { formatHours } from "@/lib/workspaces/format-duration";
import {
  invoiceLastReadAt,
  readCurrentInvoice,
  transitionInvoice,
  useInvoiceTransition,
} from "@/lib/workspaces/mutations/invoices";
import type {
  InvoiceDetail,
  InvoiceTransitionAction,
} from "@/lib/workspaces/mutations/invoices";
import {
  invoiceByIdOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";
import type {
  ClientInvoicePrefill,
  InvoicePrefill,
} from "@/lib/workspaces/queries/invoices";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";

import {
  billableCurrencies,
  clientInvoiceDetails,
  composeTotals,
  dueDateFor,
  editableHoursText,
  entryAdjustments,
  entryAmount,
  entryChoice,
  expenseAmount,
  hasBillableItems,
  heldCurrency,
  includedExpenseIdsOf,
  includedMinutes,
  lastIncludedWorkDate,
  openingEntryChoices,
  parseHoursInput,
  submitComposedInvoice,
  vatOnSupplyDate,
  withEntryChoice,
} from "./invoice-composer.logic";
import type {
  ComposerVatDecision,
  EntryChoice,
  EntryChoices,
} from "./invoice-composer.logic";
import {
  COMPOSER_STEPS,
  ComposerEntryStack,
  ComposerFooterFrame,
  ComposerFrame,
  ComposerLead,
  ComposerStackedEntry,
  ComposerTimeEntriesTable,
} from "./invoice-composer.pending";
import type { ComposerStep } from "./invoice-composer.pending";

const VAT_TREATMENT_LABELS = {
  domestic_vat: "billing.invoiceComposer.noVat",
  not_vat_payer: "billing.invoiceComposer.noVat",
  exempt: "billing.invoiceComposer.noVat",
  reverse_charge: "billing.invoiceComposer.reverseCharge",
  outside_scope: "billing.invoiceComposer.outsideScope",
} as const satisfies Record<VatTreatment, TranslationKey>;

const VAT_REASON_LABELS = {
  no_seller_profile: "billing.invoiceComposer.vatReasons.noSellerProfile",
  seller_not_vat_payer: "billing.invoiceComposer.vatReasons.sellerNotVatPayer",
  reverse_charge: "billing.invoiceComposer.vatReasons.reverseCharge",
  outside_scope: "billing.invoiceComposer.vatReasons.outsideScope",
  domestic_rate: "billing.invoiceComposer.vatReasons.domesticRate",
  no_vat_rate: "billing.invoiceComposer.vatReasons.noVatRate",
  client_country_unconfirmed:
    "billing.invoiceComposer.vatReasons.clientCountryUnconfirmed",
  client_vat_id_invalid:
    "billing.invoiceComposer.vatReasons.clientVatIdInvalid",
} as const satisfies Record<InvoicePrefill["vat"]["reason"], TranslationKey>;

type PrefillEntry = InvoicePrefill["timeEntries"][number];
type PrefillExpense = InvoicePrefill["expenses"][number];

type ComposedInvoiceDetails = {
  id: string;
  /** The matter the invoice was saved under, fixed when it was submitted. */
  workspaceId: string;
  totalAmount: number | null;
  currency: string;
  dueDate: string | null;
  /** When the cached invoice was last read; only a later read tells more. */
  lastReadAt: number;
};

/** Why a draft is one: nobody asked to issue it, or issuing it did not work. */
type DraftReason = "not_requested" | "refused" | "not_issued";

/** The composed invoice as last known. */
export type ComposedInvoice = ComposedInvoiceDetails &
  (
    | { status: "draft"; reason: DraftReason }
    /** The number is null when the issued invoice could not be read. */
    | { status: "issued"; invoiceNumber: string | null }
    /** Issued, then voided by someone before it was read back. */
    | { status: "void"; invoiceNumber: string | null }
    | { status: "unconfirmed" }
  );

type ComposedInvoiceContext = {
  workspaceId: string;
  reason: DraftReason;
  lastReadAt: number;
};

const composedInvoiceOf = (
  invoice: InvoiceDetail,
  { workspaceId, reason, lastReadAt }: ComposedInvoiceContext,
): ComposedInvoice => {
  const details = {
    id: invoice.id,
    workspaceId,
    totalAmount: invoice.totalAmount,
    currency: invoice.currency,
    dueDate: invoice.dueDate,
    lastReadAt,
  };
  const { status, invoiceNumber } = invoice;
  switch (status) {
    case "draft":
      return { ...details, status, reason };
    case "finalized":
    case "sent":
    case "paid":
      return { ...details, status: "issued", invoiceNumber };
    case "void":
      return { ...details, status, invoiceNumber };
    default:
      status satisfies never;
      return panic("Unknown invoice status");
  }
};

/** The composed invoice after a confirmed transition nobody read back yet. */
const afterTransition = (
  invoice: ComposedInvoice,
  action: InvoiceTransitionAction,
): ComposedInvoice => {
  const details = {
    id: invoice.id,
    workspaceId: invoice.workspaceId,
    totalAmount: invoice.totalAmount,
    currency: invoice.currency,
    dueDate: invoice.dueDate,
    lastReadAt: invoice.lastReadAt,
  };
  const invoiceNumber =
    invoice.status === "issued" || invoice.status === "void"
      ? invoice.invoiceNumber
      : null;
  switch (action) {
    case "finalize":
    case "send":
      return { ...details, status: "issued", invoiceNumber };
    case "void":
      return { ...details, status: "void", invoiceNumber };
    case "revert_to_draft":
      return { ...details, status: "draft", reason: "not_requested" };
    default:
      action satisfies never;
      return panic("Unknown invoice transition");
  }
};

const isInvoiceLanguage = (value: string | null): value is InvoiceLanguage =>
  INVOICE_LANGUAGES.some((language) => language === value);

/** A muted note saying where a prefilled value came from. */
const SourceHint = ({ children }: { children: ReactNode }) => (
  <span className="text-muted-foreground text-xs">{children}</span>
);

const Callout = ({ children }: { children: ReactNode }) => (
  <div className="bg-muted text-muted-foreground flex items-start gap-2 rounded-lg px-3 py-2 text-sm">
    <InfoIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
    <span>{children}</span>
  </div>
);

/** Text dimmed while its row is left off the invoice. */
const RowText = ({
  excluded,
  className,
  children,
}: {
  excluded: boolean;
  className?: string;
  children: ReactNode;
}) => (
  <span
    className={cn(
      // A table cell sets its lines tight, which cuts the letters below them.
      "leading-5",
      excluded && "text-muted-foreground",
      className,
    )}
  >
    {children}
  </span>
);

type ClientComposerMatter = ClientInvoicePrefill["matters"][number];

type ClientComposer = {
  emptyAction?: ReactNode;
  periodFields?: RefObject<HTMLDivElement | null>;
  clientId: string;
  matters: readonly ClientComposerMatter[];
};

/** A saved invoice and the buyer it was composed for. */
export type SavedInvoice = {
  invoice: ComposedInvoice;
  buyerName: string | null;
};

type InvoiceComposerProps = {
  activityGrant?: InvoicePrefillGrant;
  grant: BillingReadGrant;
  client?: ClientComposer;
  workspaceId: string;
  prefill: InvoicePrefill;
  /**
   * Hands the saved invoice to a parent that shows its confirmation. Saving
   * refreshes the prefill this composer is built from, so a parent whose
   * prefill can change (a client's matters) must own the confirmation.
   */
  onSaved?: (saved: SavedInvoice) => void;
  /** Tells a parent how a save goes, see `useWorkBeingSaved`. */
  onSaveProgress?: (progress: SaveProgress) => void;
  refusal?: WorkRefusal | null;
  /**
   * Submitted time and draft expenses on the matter the viewer may approve;
   * zero for someone who cannot approve them.
   */
  pendingApprovalCount: number;
};

type WorkConflict = {
  code: InvoicedWorkCode;
  invoice: NonNullable<SafeErrorBody["existingInvoice"]> | null;
};

const isWorkCode = (code: unknown) =>
  code === INVOICED_WORK.timeEntry || code === INVOICED_WORK.expense;
const isInvoicedWork = (error: unknown) =>
  APIError.is(error) && error.status === 409 && isWorkCode(error.code);

const invoiceDestination = v.object({
  workspaceId: uuidSchema,
  invoiceId: uuidSchema,
});

// The destination belongs only to this review. Normalized errors omit it.
const conflictInvoice = (value: unknown) => {
  const parsed = v.safeParse(
    v.object({ existingInvoice: invoiceDestination }),
    value,
  );
  return parsed.success ? parsed.output.existingInvoice : null;
};

type WorkRefusal = WorkConflict & {
  selection: "reading" | "unavailable" | "unchanged" | "updated";
};

const WorkConflictNotice = ({
  refusal,
  reason,
  view,
  children,
}: {
  refusal: WorkRefusal;
  reason: RefObject<HTMLDivElement | null>;
  view: "empty" | "items";
  children?: ReactNode;
}) => {
  const t = useTranslations("billing.invoiceComposer");
  useMountEffect(() => reason.current?.focus());
  const empty = view === "empty";
  return (
    <div
      className={cn(
        "mx-auto flex w-full flex-col gap-4 px-4",
        empty
          ? "max-w-lg items-center py-12 text-center"
          : "max-w-5xl py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6",
      )}
    >
      <div
        className="flex flex-col gap-2 text-balance"
        role="status"
        tabIndex={-1}
        ref={reason}
      >
        <Heading level={2} variant={empty ? "title" : "section"}>
          {refusal.code === INVOICED_WORK.timeEntry
            ? t("timeEntryInvoiced")
            : t("expenseInvoiced")}
        </Heading>
        <p className="text-muted-foreground text-sm">
          <span>{t("notCreated")}</span>
          {!empty && refusal.selection === "updated" && (
            <>
              {" "}
              <span>{t("selectionUpdated")}</span>
            </>
          )}
        </p>
      </div>
      {(refusal.invoice !== null ||
        (children !== undefined && children !== null)) && (
        <div className="flex flex-wrap justify-center gap-2">
          {refusal.invoice && (
            <Button
              render={
                <Link
                  to="/workspaces/$workspaceId/invoices/$invoiceId"
                  params={refusal.invoice}
                  preload={false}
                />
              }
              variant={empty ? "default" : "outline"}
            >
              {t("openInvoice")}
            </Button>
          )}
          {children}
        </div>
      )}
    </div>
  );
};

type SaveOutcome = "saved" | "refused" | "unconfirmed" | WorkConflict;
type SaveProgress = "saving" | SaveOutcome;

const FIRST_REFUSAL_STATUS = 400;
const FIRST_SERVER_ERROR_STATUS = 500;

/**
 * Only the server's own refusal says that nothing was saved. A reply can be
 * lost or unreadable, a gateway can answer for a server that goes on saving,
 * and a repeated request can find its first attempt still being answered.
 */
const saveOutcomeOf = (error: unknown): SaveOutcome => {
  if (error === null) {
    return "saved";
  }
  return APIError.is(error) &&
    error.status >= FIRST_REFUSAL_STATUS &&
    error.status < FIRST_SERVER_ERROR_STATUS &&
    error.code !== IDEMPOTENCY_IN_PROGRESS_CODE
    ? "refused"
    : "unconfirmed";
};

type WorkBeingSaved<TWork> = {
  work: TWork;
  status: "saving" | "unconfirmed";
};

type UseWorkBeingSavedOptions<TWork> = {
  /** The read of the unbilled work. */
  query: Pick<
    UseQueryResult,
    "fetchStatus" | "isSuccess" | "isError" | "refetch"
  > & {
    data: TWork;
  };
  queryKey: QueryKey;
};

/**
 * The work a composer shows: as last read, except from sending an invoice
 * until its outcome is known. A refresh in between may already lack the work
 * just sent. After a lost reply the same work stays, so sending it again
 * repeats the request and finds the invoice it may have created.
 */
export const useWorkBeingSaved = <TWork,>({
  query,
  queryKey,
}: UseWorkBeingSavedOptions<TWork>) => {
  const queryClient = useQueryClient();
  const answers = () => queryClient.getQueryState(queryKey)?.dataUpdateCount;
  const [sent, setSent] = useState<WorkBeingSaved<TWork> | null>(null);
  const work = sent === null ? query.data : sent.work;
  const [refusal, setRefusal] = useState<{
    conflict: WorkConflict;
    submitted: TWork;
    answers: number | undefined;
  } | null>(null);
  const release = () => {
    setSent(null);
    setRefusal(null);
  };
  // A new answer can be structurally identical to the previous one. Only the
  // completed read (including a retry) lets a refused selection proceed again.
  const review = (): WorkRefusal | null => {
    if (!refusal) {
      return null;
    }
    if (!query.isSuccess || answers() === refusal.answers) {
      return {
        ...refusal.conflict,
        selection: query.fetchStatus === "fetching" ? "reading" : "unavailable",
      };
    }
    return {
      ...refusal.conflict,
      selection: query.data === refusal.submitted ? "unchanged" : "updated",
    };
  };
  const notice = review();
  return {
    work,
    scopeLocked: sent?.status === "saving" || awaitingWork(notice),
    submitted: refusal?.submitted,
    refusal: notice,
    readFailed: query.isError || notice?.selection === "unavailable",
    /** Goes back to the work as last read, for another period or currency. */
    release,
    onSaveProgress: (progress: SaveProgress) => {
      if (typeof progress !== "string") {
        setSent(null);
        setRefusal({ conflict: progress, submitted: work, answers: answers() });
        detached(query.refetch(), "invoice-composer.refetch-refused");
        return;
      }
      switch (progress) {
        case "saving":
        case "unconfirmed":
          setRefusal(null);
          setSent({ work, status: progress });
          return;
        case "saved":
          release();
          return;
        case "refused":
          // Often the work was billed elsewhere: show what is left.
          setSent(null);
          detached(query.refetch(), "invoice-composer.refetch-refused");
          return;
        default:
          progress satisfies never;
          panic("Unknown invoice save progress");
      }
    },
  };
};

type PrefillReadProblemProps = {
  /** The read that failed, was cancelled or waits for a connection. */
  query: Pick<UseQueryResult, "error" | "fetchStatus" | "refetch">;
};

/** Says that the unbilled work could not be read. */
export const PrefillReadProblem = ({ query }: PrefillReadProblemProps) => {
  const t = useTranslations();
  const { error, fetchStatus, refetch } = query;
  if (error !== null) {
    return (
      <ContactReadError
        error={error}
        onRetry={() => detached(refetch(), "invoice-composer.refetch-prefill")}
      />
    );
  }
  return (
    <div className="p-3">
      <QueryViewFeedback
        message={
          fetchStatus === "paused"
            ? t("common.networkError")
            : t("billing.clientComposer.loadFailed")
        }
        view={{ type: "error", error, retry: refetch }}
      />
    </div>
  );
};

const useExpenseSelection = (expenses: readonly PrefillExpense[]) => {
  const [includedExpenseIds, setIncludedExpenseIds] = useState<
    ReadonlySet<string>
  >(() => new Set(expenses.map((expense) => expense.id)));
  const toggleExpenses = (
    items: readonly PrefillExpense[],
    included: boolean,
  ) => {
    if (!items.length) {
      return;
    }
    setIncludedExpenseIds((current) => {
      const next = new Set(current);
      for (const expense of items) {
        if (included) {
          next.add(expense.id);
        } else {
          next.delete(expense.id);
        }
      }
      return next;
    });
  };
  return { includedExpenseIds, toggleExpenses };
};

const useInvoiceWork = (prefill: InvoicePrefill) => {
  const flatFee = prefill.billingMode === "flat_fee";
  const [openedCurrency] = useState(prefill.currency);
  const currency = flatFee
    ? prefill.currency
    : heldCurrency({
        held: openedCurrency,
        offered: billableCurrencies([prefill]),
        preferred: prefill.currency,
      });
  const entries = prefill.timeEntries.filter(
    (entry) => entry.currency === currency,
  );
  const expenses = flatFee
    ? []
    : prefill.expenses.filter((expense) => expense.currency === currency);

  const noWork =
    prefill.flatFeeAmount === null &&
    entries.length === 0 &&
    expenses.length === 0;
  return { flatFee, currency, entries, expenses, noWork };
};

/**
 * Three steps from a matter's unbilled work to an issued invoice: choose and
 * adjust the items, check the prefilled details, then issue. Nothing is
 * written until "Save as draft" or "Issue invoice"; the totals shown are the
 * totals the invoice gets, computed by the same calculation the API runs.
 */
export const InvoiceComposer = ({
  activityGrant,
  grant,
  workspaceId,
  prefill,
  client,
  onSaved,
  onSaveProgress,
  refusal,
  pendingApprovalCount,
}: InvoiceComposerProps) => {
  const { flatFee, currency, entries, expenses, noWork } =
    useInvoiceWork(prefill);
  const [step, setStep] = useState<ComposerStep>("items");
  const invoiceDateField = useRef<HTMLDivElement>(null);
  const reason = useRef<HTMLDivElement>(null);
  const [choices, setChoices] = useState<EntryChoices>(() =>
    openingEntryChoices(entries),
  );
  const { includedExpenseIds, toggleExpenses } = useExpenseSelection(expenses);
  const [invoiceDate, setInvoiceDate] = useState(prefill.invoiceDate);
  const [dueDays, setDueDays] = useState(prefill.dueDays);
  const [language, setLanguage] = useState(prefill.language);
  const payment = useInvoicePaymentInstruction({
    offeredCurrency:
      client === undefined ? prefill.paymentInstructionCurrency : undefined,
    currency,
  });
  const [issued, setIssued] = useState<ComposedInvoice | null>(null);

  const selection = { entries, choices, expenses, includedExpenseIds };
  const supplyDate = lastIncludedWorkDate(selection) ?? invoiceDate;
  const vat = vatOnSupplyDate(prefill.vat, prefill.vatRatePeriods, supplyDate);
  const totals = composeTotals({
    ...selection,
    vat: { vatTreatment: vat.vatTreatment, vatRateBps: vat.vatRateBps },
    flatFeeAmount: prefill.flatFeeAmount,
  });
  const dueDate = dueDateFor(invoiceDate, dueDays);
  const includedExpenses = includedExpenseIdsOf(expenses, includedExpenseIds);
  const includedEntryIds = entries
    .filter((entry) => entryChoice(choices, entry).included)
    .map((entry) => entry.id);
  const hasItems = hasBillableItems({
    flatFeeAmount: prefill.flatFeeAmount,
    includedEntryCount: includedEntryIds.length,
    includedExpenseCount: includedExpenses.length,
  });

  const includedEntryIdSet = new Set(includedEntryIds);
  const includedExpenseIdSet = new Set(includedExpenses);
  const t = useTranslations("billing.invoiceComposer.aiNote");
  const dates = [
    ...entries
      .filter((entry) => includedEntryIdSet.has(entry.id))
      .map((entry) => entry.dateWorked),
    ...expenses
      .filter((expense) => includedExpenseIdSet.has(expense.id))
      .map((expense) => expense.dateIncurred),
  ];
  const waitingForWork = awaitingWork(refusal);
  const note = useInvoiceNote({
    placement: step === "items" && !refusal ? "inline" : "notice",
    reason,
    waitingForWork,
    workspaceId,
    language,
    invoiceDate,
    grant: client === undefined ? activityGrant : undefined,
    dates,
    flatFee,
  });
  const reviewing = note.editing || waitingForWork;
  const hasDraft = () =>
    reviewing ||
    focusDateDraft(client?.periodFields?.current) ||
    focusDateDraft(invoiceDateField.current);
  const goTo = (next: ComposerStep) => {
    if (!hasDraft()) {
      setStep(next);
    }
  };
  const invoiceWorkspaceId =
    client?.matters.find(
      (matter) =>
        matter.prefill.timeEntries.some((entry) =>
          includedEntryIdSet.has(entry.id),
        ) ||
        matter.prefill.expenses.some((expense) =>
          includedExpenseIdSet.has(expense.id),
        ),
    )?.workspaceId ?? workspaceId;
  const submit = useComposerSubmit({
    grant,
    workspaceId: invoiceWorkspaceId,
    ...(client === undefined ? {} : { client }),
    onDone: (invoice) => {
      if (onSaved === undefined) {
        setIssued(invoice);
      } else {
        onSaved({ invoice, buyerName: prefill.buyer.buyerName });
      }
    },
    onSettled: (outcome) => {
      if (typeof outcome !== "string") {
        note.remember();
        setStep("items");
      }
      onSaveProgress?.(outcome);
    },
  });

  if (issued !== null) {
    return (
      <IssuedState
        grant={grant}
        buyerName={prefill.buyer.buyerName}
        invoice={issued}
        workspaceId={issued.workspaceId}
      />
    );
  }

  const empty = currency === null || noWork;
  const notice = (
    <WorkReview
      empty={empty}
      client={client}
      refusal={refusal}
      pendingApprovalCount={pendingApprovalCount}
      workspaceId={workspaceId}
      reason={reason}
    />
  );
  if (empty) {
    return notice;
  }

  const send = (issue: boolean) => {
    if (hasDraft() || !payment.allowed(issue)) {
      return;
    }
    onSaveProgress?.("saving");
    submit.mutate({
      workspaceId,
      issue,
      body: {
        invoiceDate,
        dueDate,
        taxableSupplyDate: supplyDate,
        ...(totals === null
          ? {}
          : { expectedTotalAmount: totals.grossAmountMinor }),
        currency,
        language,
        ...(note.text ? { notes: note.text } : {}),
        ...payment.request,
        // The seller the person reviewed, even if the default changes meanwhile.
        ...(prefill.seller === null
          ? {}
          : { sellerProfileId: toSafeId<"sellerProfile">(prefill.seller.id) }),
        timeEntryIds: includedEntryIds.map((id) => toSafeId<"timeEntry">(id)),
        expenseIds: includedExpenses.map((id) => toSafeId<"expense">(id)),
        entryAdjustments: entryAdjustments(entries, choices).map(
          (adjustment) => ({
            ...adjustment,
            timeEntryId: toSafeId<"timeEntry">(adjustment.timeEntryId),
          }),
        ),
      },
    });
  };

  const showReview = reviewing && !submit.isPending;
  return (
    <>
      {notice}
      <ComposerFrame
        lead={<TotalSoFar currency={currency} totals={totals} />}
        navigation={
          showReview ? null : (
            <StepNav
              hasItems={hasItems}
              onStep={goTo}
              step={step}
              pending={submit.isPending}
            />
          )
        }
        footer={
          showReview ? null : (
            <ComposerFooter
              canSave={hasItems && vat.reason !== "no_vat_rate"}
              reviewDraft={payment.reviewDraft}
              unavailableReason={payment.unavailableReason}
              issueBlocker={prefill.issueBlockers.at(0)}
              hasItems={hasItems}
              onSave={send}
              onStep={goTo}
              pending={submit.isPending}
              step={step}
            />
          )
        }
      >
        {showReview && note.review}
        {step === "items" && (
          <ItemsStep
            choices={choices}
            {...(client === undefined ? {} : { client })}
            currency={currency}
            entries={entries}
            expenses={expenses}
            includedExpenseIds={includedExpenseIds}
            onChoice={(entry, change) => {
              if (change.included !== undefined) {
                note.remember();
              }
              setChoices((current) =>
                withEntryChoice(current, [entry], change),
              );
            }}
            onExpense={(expense, included) => {
              note.remember();
              toggleExpenses([expense], included);
            }}
            onToggleMatter={(matterEntries, matterExpenses, included) => {
              if (matterEntries.length > 0) {
                setChoices((current) =>
                  withEntryChoice(current, matterEntries, { included }),
                );
              }
              toggleExpenses(matterExpenses, included);
            }}
            prefill={{ ...prefill, vat }}
          />
        )}
        {step === "items" && note.editor && totals && (
          <div className="flex items-center justify-between gap-4 px-1 py-1 text-sm font-medium">
            <span>{t("subtotal")}</span>
            <bdi className="text-lg tabular-nums">
              {formatCurrencyAmount(totals.netAmountMinor, currency)}
            </bdi>
          </div>
        )}
        {step === "items" && note.editor}
        {step === "details" && (
          <DetailsStep
            vat={vat}
            currency={currency}
            dueDate={dueDate}
            dueDays={dueDays}
            invoiceDate={invoiceDate}
            language={language}
            onDueDays={setDueDays}
            invoiceDateField={invoiceDateField}
            onInvoiceDate={(date) => {
              if (flatFee && !dates.length) {
                note.remember();
              }
              setInvoiceDate(date);
            }}
            onLanguage={setLanguage}
            prefill={prefill}
            supplyDate={supplyDate}
          />
        )}
        {step === "issue" && (
          <>
            <InvoiceIssueStep
              reviewDraft={payment.reviewDraft}
              blockers={prefill.issueBlockers}
              clientId={prefill.clientId}
              onDetails={
                note.editing || submit.isPending
                  ? undefined
                  : () => goTo("details")
              }
              buyerName={prefill.buyer.buyerName}
              dueDate={dueDate}
              lineCount={includedEntryIds.length + includedExpenses.length}
            >
              {payment.control({
                pending: submit.isPending,
                editing: note.editing,
              })}
            </InvoiceIssueStep>
            {!submit.isPending && note.editor}
          </>
        )}
      </ComposerFrame>
    </>
  );
};

const WorkReview = ({
  empty,
  client,
  refusal,
  pendingApprovalCount,
  workspaceId,
  reason,
}: Pick<InvoiceComposerProps, "workspaceId" | "pendingApprovalCount"> & {
  empty: boolean;
  client: ClientComposer | undefined;
  refusal: WorkRefusal | null | undefined;
  reason: RefObject<HTMLDivElement | null>;
}) => {
  const actions = (
    <EmptyActions
      refusal={refusal}
      pendingApprovalCount={pendingApprovalCount}
      workspaceId={workspaceId}
    />
  );
  if (!refusal) {
    return empty ? <NothingToBill>{actions}</NothingToBill> : null;
  }
  let next: ReactNode = null;
  if (empty) {
    if (client) {
      next = refusal.invoice ? null : client.emptyAction;
    } else {
      next = actions;
    }
  }
  return (
    <>
      <WorkConflictNotice
        view={empty ? "empty" : "items"}
        refusal={refusal}
        reason={reason}
      >
        {next}
      </WorkConflictNotice>
      {refusal.selection === "reading" && (
        <QueryViewFeedback view={{ type: "pending" }} />
      )}
    </>
  );
};

const awaitingWork = (refusal: InvoiceComposerProps["refusal"]) =>
  refusal?.selection === "reading" || refusal?.selection === "unavailable";

const EmptyActions = ({
  pendingApprovalCount,
  workspaceId,
  refusal,
}: {
  refusal: WorkRefusal | null | undefined;
} & Pick<InvoiceComposerProps, "pendingApprovalCount" | "workspaceId">) => {
  const t = useTranslations();
  const approvals = pendingApprovalCount > 0;
  return (
    <>
      <Button
        render={
          <Link
            params={{ workspaceId }}
            to="/workspaces/$workspaceId/timesheets"
          />
        }
        variant={
          (refusal ? refusal.invoice !== null : approvals) ? "ghost" : "default"
        }
      >
        {t("billing.timeAndExpenses")}
      </Button>
      {approvals && (
        <Button
          variant={refusal ? "outline" : "default"}
          render={
            <Link
              params={{ workspaceId }}
              search={{ view: "approvals" }}
              to="/workspaces/$workspaceId/timesheets"
            />
          }
        >
          {t("billing.invoiceComposer.pendingApprovals", {
            count: pendingApprovalCount,
          })}
        </Button>
      )}
    </>
  );
};

/** What stands here before the matter has work to bill. */
const NothingToBill = ({ children }: { children: ReactNode }) => {
  const t = useTranslations();
  return (
    <EmptyScreenShell
      description={t("billing.invoiceComposer.nothingToBill")}
      preview={<InvoicesPreview />}
    >
      {children}
    </EmptyScreenShell>
  );
};

type TotalSoFarProps = {
  /** Null while no total can be given. */
  totals: InvoiceTotals | null;
  currency: string;
};

const TotalSoFar = ({ totals, currency }: TotalSoFarProps) => {
  const t = useTranslations("billing.invoiceComposer");
  if (totals === null) {
    return <ComposerLead>—</ComposerLead>;
  }
  const detail =
    totals.vatAmountMinor === 0
      ? {}
      : {
          detail: t("vatSummary", {
            net: formatCurrencyAmount(totals.netAmountMinor, currency),
            vat: formatCurrencyAmount(totals.vatAmountMinor, currency),
          }),
        };
  return (
    <ComposerLead {...detail}>
      {formatCurrencyAmount(totals.grossAmountMinor, currency)}
    </ComposerLead>
  );
};

type DraftEndpoint = ReturnType<typeof api.invoices>;
type InstructedBody = Parameters<
  DraftEndpoint["payment-instructions"]["put"]
>[0];
type CreateInvoiceBody = Omit<
  Parameters<DraftEndpoint["put"]>[0],
  "paymentInstruction"
> &
  Partial<Pick<InstructedBody, "paymentInstruction">>;

/**
 * Creates the draft and, when asked, issues it. A refused issue keeps the
 * saved draft and says why, so nothing the person composed is lost; so
 * does an issue or read that fails after the draft was saved.
 */
export const useComposerSubmit = ({
  grant,
  workspaceId,
  client,
  onDone,
  onSettled,
}: {
  grant: BillingReadGrant;
  workspaceId: string;
  client?: ClientComposer;
  onDone: (invoice: ComposedInvoice) => void;
  onSettled: (outcome: SaveOutcome) => void;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit();
  const readDraft = <T,>(response: ApiResponse<T>) => {
    if (response.error?.status === 409 && response.error.kind === undefined) {
      const value = parseApiErrorValue(response.error.value);
      if (
        value !== null &&
        typeof value === "object" &&
        "code" in value &&
        isWorkCode(value.code)
      ) {
        onSettled({
          code: value.code,
          invoice: conflictInvoice(value),
        });
      }
    }
    return unwrapApiResponse(response);
  };
  const notifyIssueFailed = (error: unknown) => {
    const issueFailed = t("billing.invoiceComposer.issueFailed");
    // A refusal that names its reason leads with it; the person still
    // learns that the draft they composed was kept.
    notifyUserError(
      error,
      issueFailed,
      userErrorFromThrown(error, issueFailed) === issueFailed
        ? {}
        : { description: issueFailed },
    );
  };
  const createInvoiceRequest = async ({
    issue,
    body,
  }: {
    workspaceId: string;
    issue: boolean;
    body: CreateInvoiceBody;
  }): Promise<ComposedInvoice> => {
    const outcome = await submitComposedInvoice({
      issue,
      create: async () => {
        const { paymentInstruction, ...standard } = body;
        if (paymentInstruction !== undefined) {
          const {
            documentType,
            originalInvoiceId,
            creditLines,
            ...instructed
          } = standard;
          if (
            documentType !== undefined ||
            originalInvoiceId !== undefined ||
            creditLines !== undefined ||
            client !== undefined ||
            issue ||
            body.currency !== "CZK" ||
            !body.sellerProfileId
          ) {
            return panic(
              "Payment instructions require a domestic draft for one matter",
            );
          }
          const endpoint = api.invoices({
            workspaceId: toSafeId<"workspace">(workspaceId),
          });
          return readDraft(
            await submit.run({
              operation: `invoices.${workspaceId}.payment-instructions.create`,
              body: {
                ...instructed,
                currency: body.currency,
                sellerProfileId: body.sellerProfileId,
                paymentInstruction,
              } satisfies InstructedBody,
              send: async (payload, replayRequest) =>
                await invokeCapability(
                  "invoices.payment-instructions.create",
                  async (request) =>
                    endpoint["payment-instructions"].put(payload, {
                      ...request,
                      headers: {
                        "Idempotency-Key":
                          replayRequest.headers["Idempotency-Key"],
                        ...request.headers,
                      },
                    }),
                ),
            }),
          );
        }
        if (client === undefined) {
          return readDraft(
            await submit.run({
              operation: `invoices.${workspaceId}.create`,
              body: standard,
              send: async (payload, replayRequest) =>
                await invokeCapability("invoices.create", async (request) =>
                  api
                    .invoices({
                      workspaceId: toSafeId<"workspace">(workspaceId),
                    })
                    .put(payload, {
                      ...request,
                      headers: {
                        "Idempotency-Key":
                          replayRequest.headers["Idempotency-Key"],
                        ...request.headers,
                      },
                    }),
                ),
            }),
          );
        }
        const selectedTimeEntryIds = new Set(body.timeEntryIds);
        const selectedExpenseIds = new Set(body.expenseIds);
        return readDraft(
          await submit.run({
            operation: `client-invoices.${client.clientId}.create`,
            body: {
              ...clientInvoiceDetails(standard),
              matters: client.matters.flatMap((matter) => {
                const timeEntryIds = matter.prefill.timeEntries
                  .map((entry) => toSafeId<"timeEntry">(entry.id))
                  .filter((id) => selectedTimeEntryIds.has(id));
                const expenseIds = matter.prefill.expenses
                  .map((expense) => toSafeId<"expense">(expense.id))
                  .filter((id) => selectedExpenseIds.has(id));
                return timeEntryIds.length + expenseIds.length === 0
                  ? []
                  : [
                      {
                        workspaceId: toSafeId<"workspace">(matter.workspaceId),
                        timeEntryIds,
                        expenseIds,
                      },
                    ];
              }),
            },
            send: async (payload, replayRequest) =>
              await invokeCapability(
                "client-invoices.create",
                async (request) =>
                  api["client-invoices"]({
                    clientId: toSafeId<"contact">(client.clientId),
                  }).put(payload, {
                    ...request,
                    headers: {
                      "Idempotency-Key":
                        replayRequest.headers["Idempotency-Key"],
                      ...request.headers,
                    },
                  }),
              ),
          }),
        );
      },
      finalize: async (invoiceId) =>
        await transitionInvoice({
          queryClient,
          grant,
          workspaceId,
          invoiceId,
          action: "finalize",
          onFoundUndone: notifyIssueFailed,
        }),
      read: async (id) =>
        await readCurrentInvoice({
          queryClient,
          grant,
          workspaceId,
          invoiceId: id,
        }),
    });
    const { created } = outcome;
    const lastReadAt = invoiceLastReadAt(queryClient, workspaceId, created.id);
    const details = {
      id: created.id,
      workspaceId,
      totalAmount: created.totalAmount,
      currency: body.currency,
      dueDate: body.dueDate ?? null,
      lastReadAt,
    };
    switch (outcome.type) {
      case "draft":
        return outcome.invoice === null
          ? { ...details, status: "draft", reason: "not_requested" }
          : composedInvoiceOf(outcome.invoice, {
              workspaceId,
              reason: "not_requested",
              lastReadAt,
            });
      case "issued":
        return outcome.invoice === null
          ? { ...details, status: "issued", invoiceNumber: null }
          : composedInvoiceOf(outcome.invoice, {
              workspaceId,
              reason: "not_issued",
              lastReadAt,
            });
      case "refused":
        notifyIssueFailed(outcome.error);
        return { ...details, status: "draft", reason: "refused" };
      case "not_issued":
        notifyIssueFailed(outcome.error);
        // The read that found the draft is newer than the created amounts.
        return {
          ...details,
          status: "draft",
          reason: "not_issued",
          lastReadAt: 0,
        };
      case "unconfirmed":
        return { ...details, status: "unconfirmed" };
      default:
        outcome satisfies never;
        return panic("Unknown composed invoice outcome");
    }
  };
  const createInvoiceMutation = resourceMutation({
    mutation: "createInvoice",
    queryClient,
    mutationFn: createInvoiceRequest,
  });
  return useMutation({
    mutationFn: createInvoiceMutation,
    onSuccess: (invoice) => {
      for (const queryKey of [
        ...(
          client?.matters.map((matter) => matter.workspaceId) ?? [workspaceId]
        ).flatMap((id) => [
          invoicesKeys.all(id),
          timeEntriesKeys.all(id),
          expensesQueryRoot(id),
        ]),
      ]) {
        detached(
          queryClient.invalidateQueries({ queryKey }),
          "invoice-composer.invalidate",
        );
      }
      onDone(invoice);
    },
    onError: (error) => {
      if (isInvoicedWork(error)) {
        return;
      }
      notifyUserError(error, t("billing.failedToSave"), {
        unconfirmedWriteMessage: t("common.networkError"),
      });
    },
    onSettled: (_, error) => {
      if (!isInvoicedWork(error)) {
        onSettled(saveOutcomeOf(error));
      }
    },
  });
};

type StepNavProps = {
  pending: boolean;
  step: ComposerStep;
  hasItems: boolean;
  onStep: (step: ComposerStep) => void;
};

const StepNav = ({ step, hasItems, onStep, pending }: StepNavProps) => {
  const t = useTranslations();
  const position = COMPOSER_STEPS.findIndex(({ id }) => id === step);
  const reasonFor = (side: "before" | "after") => {
    if (pending) {
      return t("common.saving");
    }
    return side === "after" && !hasItems
      ? t("billing.invoiceComposer.addItemsFirst")
      : undefined;
  };
  return (
    <StepProgress
      currentStep={position}
      steps={COMPOSER_STEPS.map(({ id, label }, index) => ({
        key: id,
        label: t(label),
        onOpen: () => onStep(id),
        disabledReason: reasonFor(index < position ? "before" : "after"),
      }))}
    />
  );
};

type ItemsStepProps = {
  client?: ClientComposer;
  adjustmentMode?: "editable" | "recorded";
  prefill: InvoicePrefill;
  currency: string;
  entries: readonly PrefillEntry[];
  expenses: readonly PrefillExpense[];
  choices: EntryChoices;
  includedExpenseIds: ReadonlySet<string>;
  onChoice: (entry: PrefillEntry, change: Partial<EntryChoice>) => void;
  onExpense: (expense: PrefillExpense, included: boolean) => void;
  onToggleMatter?: (
    matterEntries: readonly PrefillEntry[],
    matterExpenses: readonly PrefillExpense[],
    included: boolean,
  ) => void;
};

const ItemsStep = ({
  client,
  adjustmentMode = "editable",
  prefill,
  currency,
  entries,
  expenses,
  choices,
  includedExpenseIds,
  onChoice,
  onExpense,
  onToggleMatter,
}: ItemsStepProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const flatFee = prefill.billingMode === "flat_fee";
  if (client !== undefined) {
    const entryById = new Map(entries.map((entry) => [entry.id, entry]));
    const expenseById = new Map(
      expenses.map((expense) => [expense.id, expense]),
    );
    const groups = client.matters.map((matter) => {
      const matterEntries: PrefillEntry[] = [];
      for (const item of matter.prefill.timeEntries) {
        const entry = entryById.get(item.id);
        if (entry !== undefined) {
          matterEntries.push(entry);
        }
      }
      const matterExpenses: PrefillExpense[] = [];
      for (const item of matter.prefill.expenses) {
        const expense = expenseById.get(item.id);
        if (expense !== undefined) {
          matterExpenses.push(expense);
        }
      }
      const totals = composeTotals({
        entries: matterEntries,
        choices,
        expenses: matterExpenses,
        includedExpenseIds,
        vat: prefill.vat,
      });
      return {
        matter,
        matterEntries,
        matterExpenses,
        amount: totals?.grossAmountMinor ?? 0,
      };
    });
    const total = groups.reduce((sum, group) => sum + group.amount, 0);
    return (
      <div className="flex flex-col gap-4">
        <Callout>{t("billing.clientComposer.visibility")}</Callout>
        {groups.map(({ matter, matterEntries, matterExpenses, amount }) => {
          const allIncluded =
            matterEntries.every(
              (entry) => entryChoice(choices, entry).included,
            ) &&
            matterExpenses.every((expense) =>
              includedExpenseIds.has(expense.id),
            );
          return (
            <section className="flex flex-col gap-3" key={matter.workspaceId}>
              <div className="flex flex-wrap items-center gap-3">
                <Checkbox
                  aria-label={t("billing.clientComposer.includeMatter", {
                    matterName: matter.name,
                  })}
                  checked={allIncluded}
                  onCheckedChange={(included) => {
                    if (onToggleMatter) {
                      onToggleMatter(matterEntries, matterExpenses, included);
                      return;
                    }
                    for (const entry of matterEntries) {
                      onChoice(entry, { included });
                    }
                    for (const expense of matterExpenses) {
                      onExpense(expense, included);
                    }
                  }}
                />
                <MatterIcon
                  className="size-5"
                  matter={{
                    id: matter.workspaceId,
                    color: matter.color,
                    name: matter.name,
                  }}
                />
                <Heading className="min-w-0 flex-1" level={2} variant="label">
                  <bdi>{matter.name}</bdi>
                </Heading>
                <span className="text-sm font-medium tabular-nums">
                  {formatCurrencyAmount(amount, currency)}
                </span>
              </div>
              <meter
                aria-label={matter.name}
                className="h-2 w-full"
                value={total === 0 ? 0 : amount / total}
              />
              <ItemsStep
                adjustmentMode="recorded"
                prefill={matter.prefill}
                currency={currency}
                entries={matterEntries}
                expenses={matterExpenses}
                choices={choices}
                includedExpenseIds={includedExpenseIds}
                onChoice={onChoice}
                onExpense={onExpense}
              />
              <p className="text-muted-foreground text-end text-xs tabular-nums">
                {t("billing.clientComposer.matterSubtotal", {
                  amount: formatCurrencyAmount(amount, currency),
                  share: format.number(total === 0 ? 0 : amount / total, {
                    style: "percent",
                    maximumFractionDigits: 1,
                  }),
                })}
              </p>
            </section>
          );
        })}
      </div>
    );
  }
  const otherCurrencyCount =
    prefill.timeEntries.length -
    entries.length +
    (flatFee ? 0 : prefill.expenses.length - expenses.length);
  const includedCount = entries.filter(
    (entry) => entryChoice(choices, entry).included,
  ).length;
  return (
    <div className="flex flex-col gap-4">
      {flatFee && prefill.flatFeeAmount !== null && (
        <BillingCard
          note={
            <p className="text-muted-foreground text-sm">
              {t("billing.invoiceComposer.flatFee", {
                amount: formatCurrencyAmount(prefill.flatFeeAmount, currency),
              })}
            </p>
          }
          title={t("billing.invoiceComposer.flatFeeLine")}
        />
      )}
      {otherCurrencyCount > 0 && (
        <Callout>
          {t("billing.invoiceComposer.otherCurrency", {
            count: otherCurrencyCount,
            currency,
          })}
        </Callout>
      )}
      {entries.length > 0 && (
        <BillingCard
          aside={t("billing.invoiceComposer.timeSummary", {
            count: includedCount,
            hours: formatHours(includedMinutes(entries, choices) / 60),
          })}
          title={t("billing.invoiceComposer.timeEntries")}
        >
          <TimeEntriesTable
            choices={choices}
            currency={currency}
            entries={entries}
            locked={flatFee || adjustmentMode === "recorded"}
            onChoice={onChoice}
          />
        </BillingCard>
      )}
      {!flatFee && expenses.length > 0 && (
        <BillingCard title={t("common.expenses")}>
          <ExpensesTable
            currency={currency}
            expenses={expenses}
            includedExpenseIds={includedExpenseIds}
            onExpense={onExpense}
          />
        </BillingCard>
      )}
    </div>
  );
};

/** Hours being typed, until the person leaves the field. */
type TypedHours = {
  entryId: PrefillEntry["id"];
  text: string;
  /** Which layout it was typed in. */
  phone: boolean;
};

type TimeEntriesTableProps = {
  entries: readonly PrefillEntry[];
  choices: EntryChoices;
  currency: string;
  locked: boolean;
  onChoice: (entry: PrefillEntry, change: Partial<EntryChoice>) => void;
};

const TimeEntriesTable = ({
  entries,
  choices,
  currency,
  locked,
  onChoice,
}: TimeEntriesTableProps) => {
  const t = useTranslations();
  const nameTimekeeper = useTimekeeperName();
  const listDate = useListDate();
  const isPhone = useIsMobile();
  // Held above both layouts: a window crossing their width while someone types
  // builds the field again, and must not lose what is in it.
  const [typed, setTyped] = useState<TypedHours | null>(null);
  const partsOf = (entry: PrefillEntry) => {
    const choice = entryChoice(choices, entry);
    const excluded = !choice.included;
    return {
      timekeeper: nameTimekeeper({
        userId: entry.userId,
        name: entry.timekeeperName,
      }),
      include: (
        <Checkbox
          aria-label={t("billing.invoiceComposer.include")}
          checked={choice.included}
          onCheckedChange={(checked) => onChoice(entry, { included: checked })}
        />
      ),
      date: listDate(entry.dateWorked),
      narrative: (
        <RowText excluded={excluded}>
          <TruncatedText lines={2}>
            {entry.invoiceNarrative ?? entry.narrative}
          </TruncatedText>
        </RowText>
      ),
      billedTime: (
        <BilledHoursInput
          disabled={locked || excluded}
          loggedMinutes={entry.durationMinutes}
          minutes={choice.billedMinutes}
          recordedMinutes={entry.billedMinutes}
          onCommit={(billedMinutes) => onChoice(entry, { billedMinutes })}
          onType={(text) =>
            setTyped(
              text === null
                ? null
                : { entryId: entry.id, phone: isPhone, text },
            )
          }
          carried={
            typed?.entryId === entry.id && typed.phone !== isPhone
              ? typed.text
              : null
          }
        />
      ),
      rate: formatCurrencyAmount(entry.rateAtEntry, currency),
      worth: (
        <RowText
          className={cn(
            "font-medium",
            choice.noCharge && "text-muted-foreground line-through",
          )}
          excluded={excluded}
        >
          {formatCurrencyAmount(
            entryAmount(entry, { ...choice, noCharge: false }),
            currency,
          )}
        </RowText>
      ),
      noCharge: choice.noCharge && (
        <RowText excluded={excluded}>
          {t("billing.invoiceComposer.noCharge")}
        </RowText>
      ),
      noChargeSwitch: (
        <Switch
          aria-label={t("billing.invoiceComposer.noCharge")}
          checked={choice.noCharge}
          disabled={excluded}
          disabledReason={t("billing.invoiceComposer.include")}
          onCheckedChange={(noCharge) => onChoice(entry, { noCharge })}
        />
      ),
    };
  };
  if (isPhone) {
    return (
      <ComposerEntryStack>
        {entries.map((entry) => {
          const parts = partsOf(entry);
          return (
            <ComposerStackedEntry
              worth={parts.worth}
              controls={
                <>
                  {parts.billedTime}
                  <span className="text-muted-foreground">
                    {parts.rate}
                    {t("billing.rates.perHour")}
                  </span>
                  <span className="ms-auto flex items-center gap-2">
                    {locked ? (
                      parts.noCharge
                    ) : (
                      <>
                        <span aria-hidden="true">
                          {t("billing.invoiceComposer.noCharge")}
                        </span>
                        {parts.noChargeSwitch}
                      </>
                    )}
                  </span>
                </>
              }
              detail={[parts.date, parts.timekeeper]
                .filter((fact) => fact !== null)
                .join(" · ")}
              include={parts.include}
              key={entry.id}
              title={parts.narrative}
            />
          );
        })}
      </ComposerEntryStack>
    );
  }
  return (
    <ComposerTimeEntriesTable renderLabel={t}>
      {entries.map((entry) => {
        const parts = partsOf(entry);
        return (
          <TableRow key={entry.id}>
            <TableCell>{parts.include}</TableCell>
            <TableCell className="whitespace-nowrap">
              <span className="text-muted-foreground tabular-nums">
                {parts.date}
              </span>
            </TableCell>
            <TableCell className="min-w-56 whitespace-normal">
              {parts.narrative}
              {parts.timekeeper !== null && (
                <span className="text-muted-foreground block text-xs">
                  {parts.timekeeper}
                </span>
              )}
            </TableCell>
            <TableCell numeric>{parts.billedTime}</TableCell>
            <TableCell numeric tone="muted">
              {parts.rate}
            </TableCell>
            <TableCell numeric>{parts.worth}</TableCell>
            <TableCell>
              {locked ? parts.noCharge : parts.noChargeSwitch}
            </TableCell>
          </TableRow>
        );
      })}
    </ComposerTimeEntriesTable>
  );
};

type ExpensesTableProps = {
  expenses: readonly PrefillExpense[];
  includedExpenseIds: ReadonlySet<string>;
  currency: string;
  onExpense: (expense: PrefillExpense, included: boolean) => void;
};

const ExpensesTable = ({
  expenses,
  includedExpenseIds,
  currency,
  onExpense,
}: ExpensesTableProps) => {
  const t = useTranslations();
  const listDate = useListDate();
  const isPhone = useIsMobile();
  if (isPhone) {
    return (
      <ComposerEntryStack>
        {expenses.map((expense) => {
          const included = includedExpenseIds.has(expense.id);
          return (
            <ComposerStackedEntry
              worth={
                <RowText className="font-medium" excluded={!included}>
                  {formatCurrencyAmount(expenseAmount(expense), currency)}
                </RowText>
              }
              detail={listDate(expense.dateIncurred)}
              include={
                <Checkbox
                  aria-label={t("billing.invoiceComposer.include")}
                  checked={included}
                  onCheckedChange={(checked) => onExpense(expense, checked)}
                />
              }
              key={expense.id}
              title={
                <RowText excluded={!included}>
                  <TruncatedText lines={2}>
                    {expense.invoiceDescription ?? expense.description}
                  </TruncatedText>
                </RowText>
              }
            />
          );
        })}
      </ComposerEntryStack>
    );
  }
  return (
    <Table inset="card">
      <TableBody>
        {expenses.map((expense) => {
          const included = includedExpenseIds.has(expense.id);
          return (
            <TableRow key={expense.id}>
              <TableCell className="w-10">
                <Checkbox
                  aria-label={t("billing.invoiceComposer.include")}
                  checked={included}
                  onCheckedChange={(checked) => onExpense(expense, checked)}
                />
              </TableCell>
              <TableCell className="whitespace-nowrap">
                <RowText
                  className="text-muted-foreground tabular-nums"
                  excluded={!included}
                >
                  {listDate(expense.dateIncurred)}
                </RowText>
              </TableCell>
              <TableCell className="min-w-56 whitespace-normal">
                <RowText excluded={!included}>
                  <TruncatedText lines={2}>
                    {expense.invoiceDescription ?? expense.description}
                  </TruncatedText>
                </RowText>
              </TableCell>
              <TableCell numeric>
                <RowText className="font-medium" excluded={!included}>
                  {formatCurrencyAmount(expenseAmount(expense), currency)}
                </RowText>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
};

type DetailsStepProps = {
  invoiceDateField: RefObject<HTMLDivElement | null>;
  prefill: InvoicePrefill;
  vat: ComposerVatDecision<InvoicePrefill["vat"]["reason"]>;
  currency: string;
  invoiceDate: string;
  supplyDate: string;
  dueDays: number;
  dueDate: string | null;
  language: InvoiceLanguage;
  onInvoiceDate: (date: string) => void;
  onDueDays: (days: number) => void;
  onLanguage: (language: InvoiceLanguage) => void;
};

const DetailsStep = ({
  invoiceDateField,
  prefill,
  vat,
  currency,
  invoiceDate,
  supplyDate,
  dueDays,
  dueDate,
  language,
  onInvoiceDate,
  onDueDays,
  onLanguage,
}: DetailsStepProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const messageLocale = useMessageLocale();
  const dueChoices = [
    ...new Set([...INVOICE_DUE_DAY_PRESETS, prefill.dueDays]),
  ].toSorted((left, right) => left - right);
  const { buyer, seller } = prefill;
  const buyerLines = [
    buyer.buyerAddressLine1,
    [buyer.buyerPostalCode, buyer.buyerCity]
      .filter((part) => part !== null)
      .join(" "),
    buyer.buyerVatId,
  ].filter((line): line is string => line !== null && line !== "");
  return (
    <div className="flex flex-col gap-4">
      <BillingCard title={t("workspaces.sections.parties")}>
        <BillingCardBody>
          <DetailsGrid variant="list">
            <DetailsItem label={t("billing.invoiceComposer.seller")}>
              {seller === null ? (
                <Link
                  className="underline underline-offset-4"
                  to="/settings/organization/billing"
                >
                  {t("billing.invoiceComposer.addSellerProfile")}
                </Link>
              ) : (
                <span className="flex flex-col gap-1">
                  <span>{seller.legalName}</span>
                  <SourceHint>
                    {t("billing.invoiceComposer.sources.defaultSeller")}
                  </SourceHint>
                  <IssueBlockerNotes
                    blockers={prefill.issueBlockers.filter(
                      (blocker) => blocker.party === "seller",
                    )}
                    clientId={prefill.clientId}
                  />
                </span>
              )}
            </DetailsItem>
            <DetailsItem label={t("billing.invoiceComposer.buyer")}>
              <span className="flex flex-col gap-1">
                {buyer.buyerName === null ? (
                  <SourceHint>
                    {t("billing.invoiceComposer.noClient")}
                  </SourceHint>
                ) : (
                  <span className="flex flex-col">
                    <span>{buyer.buyerName}</span>
                    {buyerLines.map((line) => (
                      <bdi key={line}>{line}</bdi>
                    ))}
                    <SourceHint>
                      {t("billing.invoiceComposer.sources.client")}
                    </SourceHint>
                  </span>
                )}
                <IssueBlockerNotes
                  blockers={prefill.issueBlockers.filter(
                    (blocker) => blocker.party === "buyer",
                  )}
                  clientId={prefill.clientId}
                />
              </span>
            </DetailsItem>
          </DetailsGrid>
        </BillingCardBody>
      </BillingCard>

      <BillingCard title={t("billing.invoiceComposer.datesAndPayment")}>
        <BillingCardBody>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div ref={invoiceDateField} className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">
                {t("billing.invoices.invoiceDate")}
              </span>
              <DatePickerPopover
                dateInputLabel={t("billing.invoices.invoiceDate")}
                day="organization"
                hideClear
                onChange={(value) => {
                  if (value !== null) {
                    onInvoiceDate(value);
                  }
                }}
                value={invoiceDate}
                yearlessDate="latest"
                variant="field"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">
                {t("billing.invoiceComposer.taxableSupplyDate")}
              </span>
              <span className="text-sm tabular-nums">
                {format.dateTime(plainDateEpoch(supplyDate), MEDIUM_DATE)}
              </span>
              <SourceHint>
                {t("billing.invoiceComposer.sources.lastWorkDay")}
              </SourceHint>
              <IssueBlockerNotes
                blockers={prefill.issueBlockers.filter(
                  (blocker) =>
                    blocker.code === "invoice_taxable_supply_date_missing",
                )}
                clientId={prefill.clientId}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium" id="invoice-due-in">
              {t("billing.invoiceComposer.dueIn")}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                aria-labelledby="invoice-due-in"
                onValueChange={([chosen]) => {
                  const days = dueChoices.find(
                    (choice) => String(choice) === chosen,
                  );
                  if (days !== undefined) {
                    onDueDays(days);
                  }
                }}
                size="sm"
                value={[String(dueDays)]}
              >
                {dueChoices.map((days) => (
                  <ToggleGroupItem key={days} value={String(days)}>
                    {t("billing.invoiceComposer.days", { days })}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              {dueDate !== null && (
                <span className="text-muted-foreground text-xs tabular-nums">
                  {format.dateTime(plainDateEpoch(dueDate), MEDIUM_DATE)}
                </span>
              )}
            </div>
            <SourceHint>
              {t(
                prefill.dueDaysSource === "client"
                  ? "billing.invoiceComposer.sources.clientTerm"
                  : "billing.invoiceComposer.sources.defaultTerm",
              )}
            </SourceHint>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">{t("common.language")}</span>
            <Select
              onValueChange={(value) => {
                if (isInvoiceLanguage(value)) {
                  onLanguage(value);
                }
              }}
              value={language}
            >
              <SelectTrigger aria-label={t("common.language")}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {INVOICE_LANGUAGES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {displayLanguageName(value, {
                      displayLocale: messageLocale,
                    })}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </BillingCardBody>
      </BillingCard>

      <BillingCard title={t("billing.invoiceComposer.tax")}>
        <BillingCardBody>
          <DetailsGrid variant="list">
            <DetailsItem label={t("billing.invoiceComposer.vat")}>
              <span className="flex flex-col">
                <span>
                  {vat.vatTreatment === "domestic_vat"
                    ? t("billing.invoiceComposer.vatRate", {
                        rate: format.number(vat.vatRateBps / 100, {
                          maximumFractionDigits: 2,
                        }),
                      })
                    : t(VAT_TREATMENT_LABELS[vat.vatTreatment])}
                </span>
                <SourceHint>{t(VAT_REASON_LABELS[vat.reason])}</SourceHint>
                <IssueBlockerNotes
                  blockers={prefill.issueBlockers.filter(
                    (blocker) =>
                      blocker.code === "invoice_exemption_reason_missing",
                  )}
                  clientId={prefill.clientId}
                />
              </span>
            </DetailsItem>
            <DetailsItem label={t("common.currency")}>{currency}</DetailsItem>
          </DetailsGrid>
        </BillingCardBody>
      </BillingCard>
    </div>
  );
};

type IssueBlockerNotesProps = {
  blockers: readonly InvoiceIssueBlocker[];
  /** The contact the buyer is copied from, where buyer details are fixed. */
  clientId: string | null;
  /** Opens the step holding the invoice's own fields; absent on that step. */
  onDetails?: () => void;
};

type IssueBlockerFixProps = Omit<IssueBlockerNotesProps, "blockers"> & {
  blocker: InvoiceIssueBlocker;
};

/** The link to where a blocker is fixed, when this screen can reach it. */
const IssueBlockerFix = ({
  blocker,
  clientId,
  onDetails,
}: IssueBlockerFixProps) => {
  const t = useTranslations();
  const fix = invoiceIssueFixOf(blocker);
  switch (fix.type) {
    case "settings":
      return (
        <Link className="underline underline-offset-4" to={fix.to}>
          {t(fix.labelKey)}
        </Link>
      );
    case "client_contact":
      return clientId === null ? null : (
        <Link
          className="underline underline-offset-4"
          params={{ contactId: clientId }}
          to="/contacts/$contactId"
        >
          {t(fix.labelKey)}
        </Link>
      );
    case "invoice_field":
      return onDetails === undefined ? null : (
        <Button onClick={onDetails} size="inline" variant="link">
          {t(fix.labelKey)}
        </Button>
      );
    default:
      fix satisfies never;
      return panic("Unknown invoice issue fix");
  }
};

/** Each blocker's message beside a link to where it is fixed. */
const IssueBlockerNotes = ({
  blockers,
  clientId,
  onDetails,
}: IssueBlockerNotesProps) => {
  const t = useTranslations();
  if (blockers.length === 0) {
    return null;
  }
  return (
    <ul className="flex flex-col gap-2 text-sm">
      {blockers.map((blocker) => (
        <li className="flex items-start gap-2" key={blocker.code}>
          <InfoIcon
            aria-hidden
            className="text-muted-foreground mt-0.5 size-4 shrink-0"
          />
          <span className="flex flex-col gap-0.5">
            <span>{t(INVOICE_ISSUE_ERROR_KEYS[blocker.code])}</span>
            <IssueBlockerFix
              blocker={blocker}
              clientId={clientId}
              {...(onDetails === undefined ? {} : { onDetails })}
            />
          </span>
        </li>
      ))}
    </ul>
  );
};

type InvoiceIssueStepProps = {
  children: ReactNode;
  reviewDraft: boolean;
  /** Why issuing would be refused; empty when it can succeed. */
  blockers: readonly InvoiceIssueBlocker[];
  clientId: string | null;
  onDetails: (() => void) | undefined;
  buyerName: string | null;
  dueDate: string | null;
  lineCount: number;
};

export const InvoiceIssueStep = ({
  children,
  reviewDraft,
  blockers,
  clientId,
  onDetails,
  buyerName,
  dueDate,
  lineCount,
}: InvoiceIssueStepProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const ready = blockers.length === 0;
  const title = reviewDraft
    ? "billing.invoices.statuses.draft"
    : "billing.invoiceComposer.readyTitle";
  const issueNote = ready
    ? "billing.invoiceComposer.readyDescription"
    : "billing.invoiceComposer.notReadyDescription";
  return (
    <BillingCard
      note={
        <>
          <p className="text-muted-foreground text-sm">
            {t(
              reviewDraft
                ? "billing.invoiceComposer.instructionNotice"
                : issueNote,
            )}
          </p>
          <IssueBlockerNotes
            blockers={blockers}
            clientId={clientId}
            {...(onDetails === undefined ? {} : { onDetails })}
          />
        </>
      }
      title={t(ready ? title : "billing.invoiceComposer.notReadyTitle")}
    >
      <BillingCardBody>
        <DetailsGrid variant="list">
          <DetailsItem label={t("billing.invoiceComposer.buyer")}>
            {buyerName ?? "—"}
          </DetailsItem>
          <DetailsItem label={t("billing.invoiceComposer.lines")}>
            <span className="tabular-nums">{format.number(lineCount)}</span>
          </DetailsItem>
          <DetailsItem label={t("billing.invoices.dueDate")}>
            {dueDate === null
              ? "—"
              : format.dateTime(plainDateEpoch(dueDate), MEDIUM_DATE)}
          </DetailsItem>
        </DetailsGrid>
        {children}
      </BillingCardBody>
    </BillingCard>
  );
};

type ComposerFooterProps = {
  reviewDraft: boolean;
  unavailableReason: string | undefined;
  step: ComposerStep;
  hasItems: boolean;
  /** False while nothing is billable or no VAT rate is in force. */
  canSave: boolean;
  issueBlocker: InvoiceIssueBlocker | undefined;
  pending: boolean;
  onStep: (step: ComposerStep) => void;
  onSave: (issue: boolean) => void;
};

type InvoiceDraftDisabledReasonOptions = {
  pending: boolean;
  hasItems: boolean;
  canSave: boolean;
  t: (
    key:
      | "common.saving"
      | "billing.invoiceComposer.addItemsFirst"
      | "billing.invoiceComposer.vatReasons.noVatRate",
  ) => string;
};

const invoiceDraftDisabledReason = ({
  pending,
  hasItems,
  canSave,
  t,
}: InvoiceDraftDisabledReasonOptions) => {
  if (pending) {
    return t("common.saving");
  }
  if (!hasItems) {
    return t("billing.invoiceComposer.addItemsFirst");
  }
  if (!canSave) {
    return t("billing.invoiceComposer.vatReasons.noVatRate");
  }
  return undefined;
};

type InvoiceIssueActionsProps = Pick<
  ComposerFooterProps,
  "reviewDraft" | "onSave"
> & {
  back?: ReactElement | undefined;
  draftDisabledReason?: string | undefined;
  issueDisabledReason?: string | undefined;
};

export const InvoiceIssueActions = ({
  reviewDraft,
  onSave,
  back,
  draftDisabledReason,
  issueDisabledReason,
}: InvoiceIssueActionsProps) => {
  const t = useTranslations();
  const draft = (
    <Button
      disabled={draftDisabledReason !== undefined}
      disabledReason={draftDisabledReason}
      onClick={onSingleClick(() => onSave(false))}
      variant={reviewDraft ? "default" : "outline"}
    >
      {t("billing.invoiceComposer.saveDraft")}
    </Button>
  );
  if (reviewDraft) {
    return <DecisionBar start={back} main={draft} />;
  }
  return (
    <DecisionBar
      start={back}
      others={[draft]}
      main={
        <Button
          disabled={issueDisabledReason !== undefined}
          disabledReason={issueDisabledReason}
          onClick={onSingleClick(() => onSave(true))}
        >
          {t("billing.invoiceComposer.issueInvoice")}
        </Button>
      }
    />
  );
};

const ComposerFooter = ({
  reviewDraft,
  unavailableReason,
  step,
  hasItems,
  canSave,
  issueBlocker,
  pending,
  onStep,
  onSave,
}: ComposerFooterProps) => {
  const t = useTranslations();
  const index = COMPOSER_STEPS.findIndex(({ id }) => id === step);
  const previous = COMPOSER_STEPS[index - 1]?.id;
  const next = COMPOSER_STEPS[index + 1]?.id;
  const draftDisabledReason =
    unavailableReason ??
    invoiceDraftDisabledReason({
      pending,
      hasItems,
      canSave,
      t,
    });
  const issueDisabledReason =
    draftDisabledReason ??
    (issueBlocker === undefined
      ? undefined
      : t(INVOICE_ISSUE_ERROR_KEYS[issueBlocker.code]));
  const back = previous && (
    <Button
      disabled={pending}
      disabledReason={t("common.saving")}
      onClick={() => onStep(previous)}
      variant="ghost"
    >
      <DirectionalIcon className="size-4" icon={ArrowLeftIcon} />
      {t("common.back")}
    </Button>
  );
  return (
    <ComposerFooterFrame step={step}>
      {next === undefined ? (
        <InvoiceIssueActions
          reviewDraft={reviewDraft}
          onSave={onSave}
          back={back}
          draftDisabledReason={draftDisabledReason}
          issueDisabledReason={issueDisabledReason}
        />
      ) : (
        <DecisionBar
          start={back}
          main={
            <Button
              disabled={!hasItems}
              disabledReason={t("billing.invoiceComposer.addItemsFirst")}
              onClick={onSingleClick(() => onStep(next))}
            >
              {t(
                next === "details"
                  ? "billing.invoiceComposer.continueToDetails"
                  : "billing.invoiceComposer.continueToIssue",
              )}
              <DirectionalIcon className="size-4" icon={ArrowRightIcon} />
            </Button>
          }
        />
      )}
    </ComposerFooterFrame>
  );
};

type BilledHoursInputProps = {
  minutes: number;
  /** What the entry bills as recorded; the logged time shows once it changes. */
  recordedMinutes: number;
  loggedMinutes: number;
  disabled: boolean;
  /** What was being typed when the other layout gave way to this one. */
  carried: string | null;
  /** Hears what stands in the field unfinished; null once it is left. */
  onType: (text: string | null) => void;
  onCommit: (minutes: number) => void;
};

/**
 * Hours as the person types them; parsed into minutes when they leave the
 * field. Text that is not a number of hours reverts to the last value.
 */
const BilledHoursInput = ({
  minutes,
  recordedMinutes,
  loggedMinutes,
  disabled,
  carried,
  onType,
  onCommit,
}: BilledHoursInputProps) => {
  const t = useTranslations();
  const shown = editableHoursText(minutes, useFormattingLocale());
  // Only what this field took over or was given itself: an entry that left
  // the list and came back starts from its billed time.
  const [typed, setTyped] = useState(carried);
  return (
    <span className="flex flex-col items-end gap-0.5">
      <Input
        aria-label={t("billing.invoiceComposer.billedHours")}
        // Built again mid-edit, it takes the focus back, so leaving it commits.
        autoFocus={carried !== null}
        className="w-20"
        dir="ltr"
        disabled={disabled}
        inputMode="decimal"
        onBlur={() => {
          const parsed = parseHoursInput(typed ?? shown);
          setTyped(null);
          onType(null);
          // Leaving the field without a change decides nothing, so the entry
          // goes on following its recorded time.
          if (parsed !== null && parsed !== minutes) {
            onCommit(parsed);
          }
        }}
        onChange={(event) => {
          setTyped(event.target.value);
          onType(event.target.value);
        }}
        onFocus={() => {
          // Taken over, it is typed here from now on.
          if (typed !== null) {
            onType(typed);
          }
        }}
        size="sm"
        value={typed ?? shown}
      />
      {minutes !== recordedMinutes && (
        <span className="text-muted-foreground text-xs tabular-nums">
          {t("billing.invoiceComposer.loggedHours", {
            hours: formatHours(loggedMinutes / 60),
          })}
        </span>
      )}
    </span>
  );
};

type IssuedStateProps = {
  grant: BillingReadGrant;
  workspaceId: string;
  invoice: ComposedInvoice;
  buyerName: string | null;
  /** Further actions beside opening the invoice. */
  actions?: ReactNode;
};

/** Whether reading the invoice can still tell more than the composer knows. */
const needsReading = (invoice: ComposedInvoice): boolean => {
  switch (invoice.status) {
    case "draft":
      return invoice.reason === "not_issued";
    case "issued":
      return invoice.invoiceNumber === null;
    case "void":
      return false;
    case "unconfirmed":
      return true;
    default:
      invoice satisfies never;
      return panic("Unknown composed invoice status");
  }
};

const useComposedTitle = (invoice: ComposedInvoice): string => {
  const t = useTranslations();
  switch (invoice.status) {
    case "draft":
      return t("billing.invoiceComposer.draftSavedTitle");
    case "issued":
      return invoice.invoiceNumber === null
        ? t("billing.invoiceComposer.issuedWithoutNumberTitle")
        : t("billing.invoiceComposer.issuedTitle", {
            number: invoice.invoiceNumber,
          });
    case "void":
      return [invoice.invoiceNumber, t("billing.invoices.statuses.void")]
        .filter((part) => part !== null)
        .join(" · ");
    case "unconfirmed":
      return t("billing.invoices.statusUnconfirmed");
    default:
      invoice satisfies never;
      return panic("Unknown composed invoice status");
  }
};

type InvoiceSaveResultProps = {
  title: string;
  status: "saved" | "notice";
  paymentInstruction: InvoiceDetail["paymentInstruction"];
  buyerName: string | null;
  invoice: Pick<ComposedInvoiceDetails, "totalAmount" | "currency" | "dueDate">;
  children: ReactNode;
};

export const InvoiceSaveResult = ({
  title,
  paymentInstruction,
  status,
  buyerName,
  invoice,
  children,
}: InvoiceSaveResultProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const summary = [
    buyerName,
    invoice.totalAmount === null
      ? null
      : formatCurrencyAmount(invoice.totalAmount, invoice.currency),
    invoice.dueDate === null
      ? null
      : t("billing.invoiceComposer.dueOn", {
          date: format.dateTime(plainDateEpoch(invoice.dueDate), MEDIUM_DATE),
        }),
  ].filter((part) => part !== null);
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-16 text-center">
      <span className="bg-muted flex size-14 items-center justify-center rounded-full">
        {status === "notice" ? (
          <InfoIcon aria-hidden className="size-7" />
        ) : (
          <CircleCheckIcon aria-hidden className="size-7" />
        )}
      </span>
      <div className="flex flex-col gap-1">
        <Heading level={2} variant="section">
          {title}
        </Heading>
        <p className="text-muted-foreground text-sm tabular-nums">
          {summary.join(" · ")}
        </p>
        <InvoiceDraftPayment method={paymentInstruction} />
      </div>
      <div className="flex flex-wrap justify-center gap-2">{children}</div>
    </div>
  );
};

export const IssuedState = ({
  grant,
  workspaceId,
  invoice: composed,
  buyerName,
  actions,
}: IssuedStateProps) => {
  const t = useTranslations();
  const detail = useQuery({
    ...invoiceByIdOptions(grant, { workspaceId, invoiceId: composed.id }),
    enabled: needsReading(composed),
  });
  const lastRead =
    detail.data === undefined || detail.dataUpdatedAt === composed.lastReadAt
      ? composed
      : composedInvoiceOf(detail.data, {
          workspaceId,
          reason: composed.status === "draft" ? composed.reason : "not_issued",
          lastReadAt: detail.dataUpdatedAt,
        });
  const transition = useInvoiceTransition({
    grant,
    workspaceId,
    invoiceId: composed.id,
    read: detail,
  });
  const invoice =
    transition.state.type === "applied_unread"
      ? afterTransition(lastRead, transition.state.action)
      : lastRead;
  const unconfirmed =
    invoice.status === "unconfirmed" || transition.state.type === "unconfirmed";
  const needsRefresh =
    unconfirmed ||
    transition.state.type === "applied_unread" ||
    transition.state.type === "read_failed" ||
    (invoice.status === "draft" &&
      invoice.reason === "not_requested" &&
      detail.data === undefined) ||
    (invoice.status === "issued" && invoice.invoiceNumber === null);
  const composedTitle = useComposedTitle(invoice);
  const title = unconfirmed
    ? t("billing.invoices.statusUnconfirmed")
    : composedTitle;
  return (
    <InvoiceSaveResult
      buyerName={buyerName}
      invoice={invoice}
      status={unconfirmed || invoice.status === "void" ? "notice" : "saved"}
      paymentInstruction={
        invoice.status === "draft" && !unconfirmed
          ? detail.data?.paymentInstruction
          : undefined
      }
      title={title}
    >
      {needsRefresh && (
        <Button
          disabled={transition.check.pending}
          disabledReason={t("common.loading")}
          loading={transition.check.pending}
          onClick={transition.check.run}
        >
          {t("common.refresh")}
        </Button>
      )}
      {!unconfirmed &&
        invoice.status === "draft" &&
        invoice.reason === "not_issued" && (
          <InvoiceTransitionButton action="finalize" transition={transition}>
            {t("billing.invoiceComposer.issueInvoice")}
          </InvoiceTransitionButton>
        )}
      <InvoicePdfDownloadButton
        invoiceId={invoice.id}
        workspaceId={workspaceId}
      />
      <Button
        render={
          <Link
            params={{ workspaceId, invoiceId: invoice.id }}
            to="/workspaces/$workspaceId/invoices/$invoiceId"
          />
        }
        variant={
          unconfirmed ||
          (invoice.status === "draft" && invoice.reason === "not_issued")
            ? "outline"
            : "default"
        }
      >
        {t("billing.invoiceComposer.openInvoice")}
      </Button>
      {actions}
    </InvoiceSaveResult>
  );
};
