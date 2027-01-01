import { useId, useState } from "react";
import type { ReactNode } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DefinedUseQueryResult } from "@tanstack/react-query";
import { getRouteApi, Link, Navigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { CURRENCY_CODE_LENGTH } from "@stll/api-contract";
import { applyMarkupCents, timeEntryAmount } from "@stll/money";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { FaceLabelPending } from "@stll/ui/control-face";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { UndoIcon, XCircleIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { MatterIcon } from "@stll/ui/matter-icon";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";
import { Textarea } from "@stll/ui/textarea";
import { cn } from "@stll/ui/utils";

import { BillingCard } from "@/components/billing/billing-card.pending";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { INVOICE_DOCUMENT_TYPE_LABELS } from "@/components/billing/invoice-document-type";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { PageBackBar } from "@/components/page-back";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { InvoiceDraftPayment } from "@/features/billing/invoice-draft-payment";
import {
  CorrectedInvoiceLink,
  CorrectionNextStep,
} from "@/features/billing/invoice-removal-action";
import { InvoiceSettlementAccountPicker } from "@/features/billing/invoice-settlement-account-picker";
import {
  InvoiceActionButton,
  InvoiceActionGate,
  InvoiceBlockNotice,
  InvoiceConfirm,
  InvoiceTransitionButton,
  InvoiceTransitionNotice,
  useInvoiceBlock,
} from "@/features/billing/invoice-transition";
import { usePermissions } from "@/hooks/use-permissions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { useCallerFeatureAdmission } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import {
  schemaFormOptions,
  toFormErrors,
  trimmedStringSchema,
} from "@/lib/schema";
import { useQueryViewError } from "@/lib/use-query-view";
import { formatHours } from "@/lib/workspaces/format-duration";
import {
  type InvoiceTransition,
  useInvoiceTransition,
} from "@/lib/workspaces/mutations/invoices";
import {
  invoiceByIdOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";
import type { InvoiceStatus } from "@/lib/workspaces/queries/invoices";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";
import { BillingLead } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/billing-page.pending";
import { InvoiceActions } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-actions";
import {
  AdvanceDeductedBySection,
  InvoiceAdvanceDeductionsSection,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-advance-deductions";
import { InvoiceLineEditor } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-line-editor";
import {
  InvoicePaymentsSection,
  RecordPaymentDialog,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-payments";
import { isPartiallyPaid } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-payments.logic";
import {
  InvoiceSendsSection,
  SendInvoiceForm,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-sends";
import {
  canTakeInvoiceBack,
  leadingAmount,
  nextInvoiceStep,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-standing.logic";
import {
  InvoiceDocumentTypeBadge,
  InvoiceStatusText,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-status-badge";
import { isOverdue } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/matter-outstanding.logic";
import { useInvoiceDay } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/use-invoice-day";
import { PermissionGate } from "@/routes/_protected.workspaces/$workspaceId/-components/permission-gate";

import {
  InfoCell,
  InvoiceDetailBody,
  InvoiceDetailInfo,
  InvoiceDetailShell,
  InvoiceDetailSkeleton,
  InvoiceEntrySection,
  InvoiceEntryTable,
  InvoiceLineHead,
} from "./-invoice-detail.pending";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/invoices/$invoiceId",
);

export function InvoiceDetailPage() {
  const { workspaceId, invoiceId } = routeApi.useParams({
    select: (p) => ({ workspaceId: p.workspaceId, invoiceId: p.invoiceId }),
  });
  return (
    <PermissionGate
      denied={
        <Navigate
          params={{ workspaceId }}
          replace
          to="/workspaces/$workspaceId"
        />
      }
      pending={
        <InvoiceDetailShell
          bar={
            <InvoiceBar
              title={<FaceLabelPending className="w-24" />}
              workspaceId={workspaceId}
            />
          }
        >
          <InvoiceDetailSkeleton />
        </InvoiceDetailShell>
      }
      permissions={BILLING_MATTER_READ_PERMISSION}
    >
      {(grant) => (
        <InvoiceDetailRead
          grant={grant}
          invoiceId={invoiceId}
          workspaceId={workspaceId}
        />
      )}
    </PermissionGate>
  );
}

type InvoiceBarProps = {
  badge?: ReactNode;
  /** The invoice's number, or what kind of document has none yet. */
  title: ReactNode;
  workspaceId: string;
};

const InvoiceBar = ({ badge, title, workspaceId }: InvoiceBarProps) => {
  const t = useTranslations();
  return (
    <PageBackBar
      back={{
        label: t("common.back"),
        link: (
          <Link
            params={{ workspaceId }}
            to="/workspaces/$workspaceId/invoices"
          />
        ),
      }}
      title={title}
    >
      {badge}
    </PageBackBar>
  );
};

type InvoiceDetailProps = {
  grant: BillingReadGrant;
  workspaceId: string;
  invoiceId: string;
};

const InvoiceDetailRead = ({
  grant,
  workspaceId,
  invoiceId,
}: InvoiceDetailProps) => {
  const t = useTranslations();
  const detail = useQuery(
    invoiceByIdOptions(grant, { workspaceId, invoiceId }),
  );
  const view = queryView(detail);
  useQueryViewError(view, "InvoiceDetailRead:query");
  if (detail.data === undefined) {
    return view.type === "pending" ? (
      <InvoiceDetailShell
        bar={
          <InvoiceBar
            title={<FaceLabelPending className="w-24" />}
            workspaceId={workspaceId}
          />
        }
      >
        <InvoiceDetailSkeleton />
      </InvoiceDetailShell>
    ) : (
      <InvoiceDetailShell
        bar={
          <InvoiceBar
            title={t(INVOICE_DOCUMENT_TYPE_LABELS.invoice)}
            workspaceId={workspaceId}
          />
        }
      >
        <InvoiceDetailBody>
          <QueryViewFeedback view={view} />
        </InvoiceDetailBody>
      </InvoiceDetailShell>
    );
  }
  const { data: invoice } = detail;
  return (
    <InvoiceDetailShell
      bar={
        <InvoiceBar
          badge={
            invoice.invoiceNumber !== null && (
              <InvoiceDocumentTypeBadge documentType={invoice.documentType} />
            )
          }
          title={
            invoice.invoiceNumber ??
            t(INVOICE_DOCUMENT_TYPE_LABELS[invoice.documentType])
          }
          workspaceId={workspaceId}
        />
      }
    >
      <InvoiceDetail detail={detail} grant={grant} workspaceId={workspaceId} />
    </InvoiceDetailShell>
  );
};

const useDirtyLineTracker = () => {
  const [dirtyLineIds, setDirtyLineIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const handleLineDirtyChange = (lineId: string, dirty: boolean) => {
    setDirtyLineIds((previous) => {
      if (previous.has(lineId) === dirty) {
        return previous;
      }
      const next = new Set(previous);
      if (dirty) {
        next.add(lineId);
      } else {
        next.delete(lineId);
      }
      return next;
    });
  };
  return {
    handleLineDirtyChange,
    hasUnsavedLineEdits: dirtyLineIds.size > 0,
  };
};

/** The page's sections, whose actions all wait while the status is unknown. */
const GatedDetailBody = ({
  transition,
  children,
}: {
  transition: InvoiceTransition;
  children: ReactNode;
}) => (
  <InvoiceActionGate transition={transition}>
    <InvoiceDetailBody>{children}</InvoiceDetailBody>
  </InvoiceActionGate>
);

const InvoiceDetail = ({
  detail,
  grant,
  workspaceId,
}: Omit<InvoiceDetailProps, "invoiceId"> & {
  detail: Pick<
    DefinedUseQueryResult<InvoiceData>,
    | "data"
    | "dataUpdatedAt"
    | "error"
    | "fetchStatus"
    | "isFetching"
    | "isRefetchError"
    | "refetch"
  >;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [editOpen, setEditOpen] = useState(false);
  const [sendDialog, setSendDialog] = useState<SendDialogState>({
    type: "closed",
  });
  const [recordPaymentOpen, setRecordPaymentOpen] = useState(false);
  // Finalized on this visit: the page says so, with the way back beside it.
  const [finalizedHere, setFinalizedHere] = useState(false);
  const canUpdateInvoice = usePermissions({ invoice: ["update"] });
  const canSend =
    useCallerFeatureAdmission(CALLER_FEATURE.invoiceLinks) !== undefined;
  const { data: invoice } = detail;
  const invoiceId = invoice.id;

  const invalidateAll = () => {
    detached(
      queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      }),
      "invoices.invalidate",
    );
    detached(
      queryClient.invalidateQueries({
        queryKey: timeEntriesKeys.all(workspaceId),
      }),
      "invoices.invalidate",
    );
  };

  const { handleLineDirtyChange, hasUnsavedLineEdits } = useDirtyLineTracker();

  const transition = useInvoiceTransition({
    grant,
    workspaceId,
    invoiceId,
    read: detail,
  });

  const endpoint = api.invoices({
    workspaceId: toSafeId<"workspace">(workspaceId),
  })({
    invoiceId: toSafeId<"invoice">(invoiceId),
  });

  const removeEntryMutation = useMutation({
    mutationFn: async (timeEntryId: string) =>
      await invokeCapability("invoices.entries.remove", async (request) =>
        unwrapApiResponse(
          await endpoint.entries.delete(
            {
              timeEntryIds: [toSafeId<"timeEntry">(timeEntryId)],
            },
            request,
          ),
        ),
      ),
    onSuccess: () => {
      invalidateAll();
    },
  });

  const removeExpenseMutation = useMutation({
    mutationFn: async (expenseId: string) =>
      await invokeCapability("invoices.entries.remove", async (request) =>
        unwrapApiResponse(
          await endpoint.entries.delete(
            {
              expenseIds: [toSafeId<"expense">(expenseId)],
            },
            request,
          ),
        ),
      ),
    onSuccess: () => {
      invalidateAll();
    },
  });

  const { day, today } = useInvoiceDay();
  const overdue = isOverdue(invoice, today);
  const invoiceStatus: InvoiceStatus = invoice.status;
  const step = nextInvoiceStep({
    invoice,
    canUpdate: canUpdateInvoice,
    canSend,
  });
  const showsFinalized =
    finalizedHere && canUpdateInvoice && invoiceStatus === "finalized";

  return (
    <GatedDetailBody transition={transition}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <InvoiceLead
          invoice={invoice}
          overdue={overdue}
          workspaceId={workspaceId}
          showPreview={
            detail.fetchStatus === "idle" &&
            transition.state.type === "idle" &&
            !hasUnsavedLineEdits
          }
        />
        <InvoiceActions
          canSend={canSend}
          detail={detail}
          grant={grant}
          hasUnsavedLineEdits={hasUnsavedLineEdits}
          onEdit={() => setEditOpen(true)}
          onFinalized={() => setFinalizedHere(true)}
          onRecord={() => setRecordPaymentOpen(true)}
          onSend={() => setSendDialog({ type: "open", recipients: null })}
          revertShown={showsFinalized}
          step={step}
          transition={transition}
          workspaceId={workspaceId}
        />
      </div>

      <InvoiceTransitionNotice transition={transition} />
      {showsFinalized && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
          role="status"
        >
          <span className="text-sm">
            {t("billing.invoices.finalizedHere", {
              number: invoice.invoiceNumber ?? "",
            })}
          </span>
          {canTakeInvoiceBack(invoice) && (
            <InvoiceTransitionButton
              action="revert_to_draft"
              onDone={() => setFinalizedHere(false)}
              size="sm"
              transition={transition}
              variant="outline"
            >
              <UndoIcon className="size-3.5" />
              {t("billing.revertToDraft")}
            </InvoiceTransitionButton>
          )}
        </div>
      )}

      {today === null && <QueryViewFeedback view={day} />}
      <InvoiceDates invoice={invoice} overdue={overdue} />

      {invoice.payments.length > 0 && (
        <InvoicePaymentsSection
          canUpdate={canUpdateInvoice}
          invoice={invoice}
          invoiceId={invoiceId}
          onRecord={
            step === "record_payment" || step === "record_refund"
              ? null
              : () => setRecordPaymentOpen(true)
          }
          workspaceId={workspaceId}
        />
      )}
      <RecordPaymentDialog
        invoiceDate={invoice.invoiceDate}
        kind={invoice.documentType === "credit_note" ? "refund" : "payment"}
        currency={invoice.currency}
        invoiceId={invoiceId}
        onOpenChange={setRecordPaymentOpen}
        open={recordPaymentOpen}
        outstandingAmount={
          invoice.documentType === "credit_note"
            ? (invoice.refundLimit ?? 0)
            : invoice.outstandingAmount
        }
        workspaceId={workspaceId}
      />
      <AdvanceDeductedBySection advance={invoice} workspaceId={workspaceId} />
      <InvoiceAdvanceDeductionsSection
        invoice={invoice}
        workspaceId={workspaceId}
      />

      {/* Notes */}
      {invoice.notes && (
        <div className="rounded-lg border p-4">
          <p className="text-muted-foreground mb-1 text-xs font-medium">
            {t("common.notes")}
          </p>
          <p className="text-sm whitespace-pre-wrap">{invoice.notes}</p>
        </div>
      )}

      {invoice.lines.length > 0 && (
        <InvoiceMatterLines
          canUpdateInvoice={canUpdateInvoice}
          invoice={invoice}
          invoiceId={invoiceId}
          onLineDirtyChange={handleLineDirtyChange}
          readAt={detail.dataUpdatedAt}
        />
      )}

      {invoice.lines.length === 0 && (
        <InvoiceLegacyEntries
          editable={canUpdateInvoice && invoiceStatus === "draft"}
          invoice={invoice}
          onRemoveEntry={removeEntryMutation.mutateAsync}
          onRemoveExpense={removeExpenseMutation.mutateAsync}
        />
      )}

      <InvoiceLinkControls
        canUpdateInvoice={canUpdateInvoice}
        invoiceId={invoiceId}
        invoiceNumber={invoice.invoiceNumber}
        invoiceStatus={invoiceStatus}
        sendDialog={sendDialog}
        setSendDialog={setSendDialog}
        workspaceId={workspaceId}
      />

      {/* Edit dialog */}
      <Dialog onOpenChange={setEditOpen} open={editOpen}>
        <DialogPopup
          aria-label={t("billing.invoices.editInvoice")}
          className="max-w-md"
        >
          <div className="p-4">
            <EditInvoiceForm
              currency={invoice.currency}
              dueDate={invoice.dueDate ?? ""}
              invoiceDate={invoice.invoiceDate}
              invoiceId={invoiceId}
              invoiceNumber={invoice.invoiceNumber ?? ""}
              notes={invoice.notes ?? ""}
              onClose={() => setEditOpen(false)}
              reference={invoice.reference ?? ""}
              workspaceId={workspaceId}
            />
          </div>
        </DialogPopup>
      </Dialog>
    </GatedDetailBody>
  );
};

type InvoiceData = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoiceByIdOptions>["queryFn"]>>
>;

/** What the invoice comes to, how it stands and who it is for. */
const InvoiceLead = ({
  invoice,
  overdue,
  workspaceId,
  showPreview,
}: {
  invoice: InvoiceData;
  overdue: boolean;
  showPreview: boolean;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const lead = leadingAmount(invoice);
  const money = (amount: number) =>
    formatCurrencyAmount(amount, invoice.currency);
  const facts = [
    invoice.invoiceNumber === null ? t("billing.invoices.noNumberYet") : null,
    invoice.buyerName,
    invoice.reference,
  ].filter((fact) => fact !== null && fact !== "");
  return (
    <div className="flex min-w-0 grow basis-full flex-col gap-1 sm:basis-64">
      <BillingLead
        detail={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <InvoiceStatusText
              overdue={overdue}
              partiallyPaid={isPartiallyPaid(invoice)}
              // The line above already says that a refund is due.
              {...(lead.type === "refund"
                ? {}
                : { settlement: invoice.settlement })}
              status={invoice.status}
            />
            {facts.map((fact) => (
              <bdi key={fact}>{fact}</bdi>
            ))}
          </span>
        }
      >
        <LeadingAmountText lead={lead} money={money} />
      </BillingLead>
      {invoice.status === "draft" && (
        <InvoiceDraftPayment method={invoice.paymentInstruction} />
      )}
      {invoice.status === "draft" &&
        invoice.finalizedAt === null &&
        invoice.sellerProfileId !== null &&
        invoice.paymentInstruction === undefined && (
          <InvoiceSettlementAccountPicker
            currency={invoice.currency}
            invoiceId={invoice.id}
            sellerProfileId={invoice.sellerProfileId}
            settlementAccountId={invoice.settlementAccountId ?? null}
            workspaceId={workspaceId}
          />
        )}
      {invoice.draftNumber === "taken" && (
        <p className="text-destructive max-w-prose text-sm" role="status">
          {t("errors.apiCodes.invoiceNumberTaken")}
        </p>
      )}
      <InvoiceCreditLinks invoice={invoice} workspaceId={workspaceId} />
      {showPreview &&
        invoice.documentType === "credit_note" &&
        invoice.status === "draft" &&
        invoice.originalInvoice && (
          <CreditPreview
            preview={invoice.originalInvoice.creditPreview}
            money={money}
          />
        )}
      <CorrectedInvoiceLink
        corrected={invoice.correctedInvoice}
        workspaceId={workspaceId}
      />
      <CorrectionNextStep invoice={invoice} workspaceId={workspaceId} />
      {invoice.refundedAmount > 0 && (
        <p className="text-muted-foreground text-sm">
          {t("billing.refunds.summary", {
            amount: money(invoice.refundedAmount),
          })}
        </p>
      )}
    </div>
  );
};

const LeadingAmountText = ({
  lead,
  money,
}: {
  lead: ReturnType<typeof leadingAmount>;
  money: (amount: number) => string;
}) => {
  const t = useTranslations("billing.invoices.payments");
  switch (lead.type) {
    case "due":
      return lead.total === null
        ? t("outstandingAmount", { amount: money(lead.amount) })
        : t("outstandingOf", {
            amount: money(lead.amount),
            total: money(lead.total),
          });
    case "refund":
      return t("refundAmount", { amount: money(lead.amount) });
    case "total":
      return money(lead.amount);
    default:
      lead satisfies never;
      return panic("Unknown leading amount");
  }
};

const InvoiceDates = ({
  invoice,
  overdue,
}: {
  invoice: InvoiceData;
  overdue: boolean;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const day = (date: string) =>
    format.dateTime(plainDateEpoch(date), MEDIUM_DATE);
  return (
    <InvoiceDetailInfo>
      <InfoCell
        label={t("billing.invoices.invoiceDate")}
        value={day(invoice.invoiceDate)}
      />
      {invoice.dueDate !== null && (
        <InfoCell
          label={t("billing.invoices.dueDate")}
          value={
            <span className={cn(overdue && "text-destructive-foreground")}>
              {day(invoice.dueDate)}
            </span>
          }
        />
      )}
      {invoice.paidAt && (
        <InfoCell
          label={t("billing.invoices.paidAt")}
          value={format.dateTime(
            Temporal.Instant.from(invoice.paidAt).epochMilliseconds,
            { dateStyle: "medium" },
          )}
        />
      )}
    </InvoiceDetailInfo>
  );
};

const InvoiceMatterLines = ({
  canUpdateInvoice,
  invoice,
  invoiceId,
  onLineDirtyChange,
  readAt,
}: {
  canUpdateInvoice: boolean;
  invoice: InvoiceData;
  invoiceId: string;
  onLineDirtyChange: (lineId: string, dirty: boolean) => void;
  readAt: number;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const linesEditable =
    invoice.status === "draft" &&
    invoice.finalizedAt === null &&
    canUpdateInvoice;
  // A line shows its rate without VAT and its amount with it.
  const hasVat = invoice.lines.some(
    ({ grossAmount, netAmount }) => grossAmount !== netAmount,
  );
  const matterGroups = new Map<string, typeof invoice.lines>();
  for (const line of invoice.lines) {
    const group = matterGroups.get(line.workspaceId);
    if (group) {
      group.push(line);
    } else {
      matterGroups.set(line.workspaceId, [line]);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {invoice.workspaceId === null && (
        <p className="text-muted-foreground text-sm">
          {t("billing.clientComposer.visibility")}
        </p>
      )}
      {[...matterGroups].map(([matterId, lines]) => {
        const matter = lines.at(0)?.workspace;
        const amount = lines.reduce((sum, line) => sum + line.grossAmount, 0);
        const share =
          invoice.totalAmount === 0 ? 0 : amount / invoice.totalAmount;
        return (
          <BillingCard
            key={matterId}
            title={
              <span className="flex items-center gap-2">
                <MatterIcon
                  className="size-5"
                  matter={{
                    id: matterId,
                    color: matter?.color ?? null,
                    name: matter?.name ?? "",
                  }}
                />
                <bdi>{matter?.name ?? t("common.matter")}</bdi>
              </span>
            }
          >
            <InvoiceLineHead editable={linesEditable}>
              {t(hasVat ? "billing.invoices.amountInclVat" : "billing.amount")}
            </InvoiceLineHead>
            {lines.map((line) => (
              <div key={line.id}>
                <InvoiceLineEditor
                  line={line}
                  readAt={readAt}
                  workspaceId={line.workspaceId}
                  invoiceId={invoiceId}
                  currency={invoice.currency}
                  onDirtyChange={onLineDirtyChange}
                  editable={linesEditable && line.source !== "credited_line"}
                />
                {line.creditedById !== null && (
                  <p className="text-muted-foreground px-4 pb-2 text-xs">
                    {t("billing.invoices.creditedInFull")}
                  </p>
                )}
              </div>
            ))}
            {/* One matter bills it all, and its amount is the invoice's. */}
            {matterGroups.size > 1 && (
              <div className="flex flex-col gap-2 px-4 py-3">
                <p className="text-muted-foreground text-end text-xs tabular-nums">
                  {t("billing.clientComposer.matterSubtotal", {
                    amount: formatCurrencyAmount(amount, invoice.currency),
                    share: format.number(share, {
                      style: "percent",
                      maximumFractionDigits: 1,
                    }),
                  })}
                </p>
                <div className="bg-muted h-1 overflow-hidden rounded-full">
                  <div
                    className="bg-muted-foreground h-full"
                    style={{
                      width: `${Math.max(0, Math.min(100, share * 100))}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </BillingCard>
        );
      })}
    </div>
  );
};

const CreditPreview = ({
  preview,
  money,
}: {
  preview: NonNullable<InvoiceData["originalInvoice"]>["creditPreview"];
  money: (amount: number) => string;
}) => {
  const t = useTranslations("billing.invoices");
  const balance = ({
    excessAmount,
    outstandingAmount,
  }: NonNullable<typeof preview>["current"]) =>
    excessAmount > 0
      ? t("creditExcess", { amount: money(excessAmount) })
      : t("payments.outstandingAmount", { amount: money(outstandingAmount) });
  return (
    <p className="text-muted-foreground text-sm">
      {preview
        ? t("creditPreview", {
            current: balance(preview.current),
            projected: balance(preview.projected),
          })
        : t("creditPreviewUnavailable")}
    </p>
  );
};

/** The original a credit note corrects, or the credit notes that correct this invoice. */
const InvoiceCreditLinks = ({
  invoice,
  workspaceId,
}: {
  invoice: InvoiceData;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const original = invoice.originalInvoice;
  if (original !== null) {
    return (
      <Link
        className="text-muted-foreground text-sm underline-offset-4 hover:underline"
        params={{ workspaceId, invoiceId: original.id }}
        to="/workspaces/$workspaceId/invoices/$invoiceId"
      >
        {t("billing.invoices.creditFor", {
          invoiceNumber:
            original.invoiceNumber ?? t("billing.invoices.statuses.draft"),
        })}
      </Link>
    );
  }
  const listing = invoice.creditNotes;
  switch (listing.type) {
    case "complete":
      break;
    // More credit notes than a detail lists: the invoice list filters them.
    case "overflow":
      return (
        <Link
          className="text-muted-foreground text-sm underline-offset-4 hover:underline"
          params={{ workspaceId }}
          search={{ documentType: "credit_note" }}
          to="/workspaces/$workspaceId/invoices"
        >
          {t("billing.invoices.creditNotes")}
        </Link>
      );
    default:
      listing satisfies never;
      return panic("Unknown credit note listing");
  }
  const credits = listing.rows;
  return credits.length === 0 ? null : (
    <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-sm">
      <span>{t("billing.invoices.creditNotes")}</span>
      {credits.map((credit) => (
        <Link
          className="underline-offset-4 hover:underline"
          key={credit.id}
          params={{ workspaceId, invoiceId: credit.id }}
          to="/workspaces/$workspaceId/invoices/$invoiceId"
        >
          {credit.invoiceNumber !== null && <>{credit.invoiceNumber} · </>}
          {t(`billing.invoices.statuses.${credit.status}`)}
          {credit.refundedAmount > 0 && (
            <>
              {" "}
              ·{" "}
              {t("billing.refunds.summary", {
                amount: formatCurrencyAmount(
                  credit.refundedAmount,
                  invoice.currency,
                ),
              })}
            </>
          )}
        </Link>
      ))}
    </p>
  );
};

type RemoveLegacyEntryActionProps = {
  description: string;
  entryId: string;
  onRemove: (entryId: string) => Promise<unknown>;
};

const RemoveLegacyEntryAction = ({
  description,
  entryId,
  onRemove,
}: RemoveLegacyEntryActionProps) => {
  const t = useTranslations();
  return (
    <InvoiceConfirm
      cancelLabel={t("common.cancel")}
      confirmLabel={t("billing.invoices.removeLine")}
      description={t("billing.invoices.removeEntryConsequence")}
      describeFailure={(error) =>
        describeUserError(error, t("common.somethingWentWrong"))
      }
      onConfirm={async () => {
        await onRemove(entryId);
        return "done";
      }}
      title={t("billing.invoices.removeLineTitle", { description })}
      trigger={
        <InvoiceActionButton
          aria-label={t("billing.invoices.removeLine")}
          size="icon-xs"
          variant="ghost"
        >
          <XCircleIcon className="text-muted-foreground size-3.5" />
        </InvoiceActionButton>
      }
    />
  );
};

const InvoiceLegacyEntries = ({
  invoice,
  editable,
  onRemoveEntry,
  onRemoveExpense,
}: {
  invoice: InvoiceData;
  editable: boolean;
  onRemoveEntry: (id: string) => Promise<unknown>;
  onRemoveExpense: (id: string) => Promise<unknown>;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <>
      {/* Time entries */}
      <InvoiceEntrySection
        summary={t("billing.invoices.totalEntries", {
          count: invoice.timeEntries.length,
        })}
      >
        {invoice.timeEntries.length === 0 ? (
          <div className="text-muted-foreground py-6 text-center text-sm">
            {t("billing.invoices.noEntries")}
          </div>
        ) : (
          <InvoiceEntryTable editable={editable}>
            {invoice.timeEntries.map((entry) => (
              <TableRow key={entry.id}>
                <TableCell className="whitespace-normal">
                  <span className="leading-5">
                    {entry.workItem?.name ?? t("common.matter")}
                  </span>
                </TableCell>
                <TableCell align="start" numeric>
                  {format.dateTime(
                    plainDateEpoch(entry.dateWorked),
                    MEDIUM_DATE,
                  )}
                </TableCell>
                <TableCell className="max-w-xs" truncate>
                  {entry.invoiceNarrative ?? entry.narrative}
                </TableCell>
                <TableCell align="end" numeric>
                  {formatHours(entry.billedMinutes / 60)}
                </TableCell>
                <TableCell align="end" numeric>
                  {formatCurrencyAmount(timeEntryAmount(entry), entry.currency)}
                </TableCell>
                {editable && (
                  <TableCell>
                    <RemoveLegacyEntryAction
                      description={entry.invoiceNarrative ?? entry.narrative}
                      entryId={entry.id}
                      onRemove={onRemoveEntry}
                    />
                  </TableCell>
                )}
              </TableRow>
            ))}
          </InvoiceEntryTable>
        )}
      </InvoiceEntrySection>

      {/* Expenses */}
      {invoice.expenses.length > 0 && (
        <BillingCard title={t("billing.invoices.linkedExpenses")}>
          <ScrollArea className="h-auto">
            <Table inset="card" scroll="parent">
              <TableHeader>
                <TableRow>
                  <TableHead>{t("common.matter")}</TableHead>
                  <TableHead>{t("common.date")}</TableHead>
                  <TableHead>{t("common.description")}</TableHead>
                  <TableHead align="end">{t("billing.amount")}</TableHead>
                  {editable && <TableHead className="w-10" />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {invoice.expenses.map((expense) => (
                  <TableRow key={expense.id}>
                    <TableCell className="whitespace-normal">
                      <span className="leading-5">
                        {expense.matter?.name ?? "—"}
                      </span>
                    </TableCell>
                    <TableCell align="start" numeric>
                      {format.dateTime(
                        plainDateEpoch(expense.dateIncurred),
                        MEDIUM_DATE,
                      )}
                    </TableCell>
                    <TableCell className="max-w-xs" truncate>
                      {expense.invoiceDescription ?? expense.description}
                    </TableCell>
                    <TableCell align="end" numeric>
                      {formatCurrencyAmount(
                        applyMarkupCents({
                          amountCents: expense.amount,
                          markupPercent: expense.markup,
                        }),
                        expense.currency,
                      )}
                    </TableCell>
                    {editable && (
                      <TableCell>
                        <RemoveLegacyEntryAction
                          description={
                            expense.invoiceDescription ?? expense.description
                          }
                          entryId={expense.id}
                          onRemove={onRemoveExpense}
                        />
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </ScrollArea>
        </BillingCard>
      )}
    </>
  );
};

type SendDialogState =
  { type: "closed" } | { type: "open"; recipients: readonly string[] | null };

type InvoiceLinkControlsProps = {
  canUpdateInvoice: boolean;
  invoiceId: string;
  invoiceNumber: string | null;
  invoiceStatus: InvoiceStatus;
  sendDialog: SendDialogState;
  setSendDialog: (state: SendDialogState) => void;
  workspaceId: string;
};

function InvoiceLinkControls({
  canUpdateInvoice,
  invoiceId,
  invoiceNumber,
  invoiceStatus,
  sendDialog,
  setSendDialog,
  workspaceId,
}: InvoiceLinkControlsProps) {
  const t = useTranslations();
  const admission = useCallerFeatureAdmission(CALLER_FEATURE.invoiceLinks);
  if (!canUpdateInvoice) {
    return null;
  }
  return (
    <>
      {invoiceStatus !== "draft" && (
        <InvoiceSendsSection
          sendControl={
            admission !== undefined && invoiceStatus !== "void"
              ? {
                  type: "available",
                  admission,
                  onSendAgain: (recipients) =>
                    setSendDialog({ type: "open", recipients }),
                }
              : { type: "hidden" }
          }
          invoiceId={invoiceId}
          workspaceId={workspaceId}
        />
      )}

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setSendDialog({ type: "closed" });
          }
        }}
        open={admission !== undefined && sendDialog.type === "open"}
      >
        <DialogPopup
          aria-label={
            invoiceNumber === null
              ? undefined
              : t("billing.invoices.sending.title", { number: invoiceNumber })
          }
          className="max-w-md"
        >
          {admission !== undefined &&
          sendDialog.type === "open" &&
          invoiceNumber !== null ? (
            <SendInvoiceForm
              admission={admission}
              invoiceId={invoiceId}
              invoiceNumber={invoiceNumber}
              onClose={() => setSendDialog({ type: "closed" })}
              recipients={sendDialog.recipients}
              workspaceId={workspaceId}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
    </>
  );
}

const INVOICE_NUMBER_MAX_LENGTH = 64;

const editInvoiceSchema = v.strictObject({
  invoiceNumber: v.pipe(
    trimmedStringSchema(),
    v.maxLength(INVOICE_NUMBER_MAX_LENGTH),
  ),
  invoiceDate: v.pipe(v.string(), v.isoDate()),
  dueDate: v.union([v.literal(""), v.pipe(v.string(), v.isoDate())]),
  reference: trimmedStringSchema(),
  currency: v.pipe(trimmedStringSchema(), v.toUpperCase(), v.length(3)),
  notes: trimmedStringSchema(),
});

const EditInvoiceForm = ({
  workspaceId,
  invoiceId,
  invoiceNumber: initialNumber,
  invoiceDate: initialDate,
  dueDate: initialDueDate,
  reference: initialReference,
  currency: initialCurrency,
  notes: initialNotes,
  onClose,
}: {
  workspaceId: string;
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  reference: string;
  currency: string;
  notes: string;
  onClose: () => void;
}) => {
  const id = useId();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const isMounted = useIsMounted();
  const block = useInvoiceBlock();
  const flight = useSharedFlight([
    ...invoicesKeys.byId(workspaceId, invoiceId),
    "editInvoice",
  ]);
  // Held for as long as the form is open: an edit is a difference from what the
  // form opened with, not from a newer invoice that arrived meanwhile.
  const [openingValues] = useState({
    invoiceNumber: initialNumber,
    invoiceDate: initialDate,
    dueDate: initialDueDate,
    reference: initialReference,
    currency: initialCurrency,
    notes: initialNotes,
  });

  const form = useForm(
    schemaFormOptions({
      schema: editInvoiceSchema,
      defaultValues: openingValues,
      submitValues: "schema-output",
      onSubmit: async ({ formApi, value }) => {
        // Only what was edited here: the invoice may have changed since the
        // form opened, and a field left alone must keep its newer value.
        // The schema trims, so a typed difference can still submit the same value.
        const isEdited = (name: keyof typeof value) =>
          formApi.getFieldMeta(name)?.isDefaultValue === false &&
          value[name] !== openingValues[name];
        const changes = {
          ...(isEdited("invoiceNumber")
            ? { invoiceNumber: value.invoiceNumber || null }
            : {}),
          ...(isEdited("invoiceDate")
            ? { invoiceDate: value.invoiceDate }
            : {}),
          ...(isEdited("dueDate") ? { dueDate: value.dueDate || null } : {}),
          ...(isEdited("reference")
            ? { reference: value.reference || null }
            : {}),
          ...(isEdited("currency") ? { currency: value.currency } : {}),
          ...(isEdited("notes") ? { notes: value.notes || null } : {}),
        };
        if (Object.keys(changes).length === 0) {
          onClose();
          return;
        }
        await invokeCapability("invoices.update", async (request) => {
          const response = await api
            .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              invoiceId: toSafeId<"invoice">(invoiceId),
            })
            .patch(changes, request);
          if (response.error) {
            notifyUserError(
              toAPIError(response.error),
              t("billing.failedToSave"),
              { unconfirmedWriteMessage: t("common.networkError") },
            );
            return;
          }
          detached(
            queryClient.invalidateQueries({
              queryKey: invoicesKeys.all(workspaceId),
            }),
            "invoices.invalidate",
          );
          // A dialog closed during the save may have been opened again.
          if (isMounted()) {
            onClose();
          }
        });
      },
    }),
  );

  const { formErrors, dirty } = useSelector(form.store, (s) => ({
    formErrors: toFormErrors(s.fieldMeta),
    dirty: !s.isDefaultValue,
  }));

  return (
    <Form
      dirty={dirty}
      onDiscard={() => form.reset()}
      errors={formErrors}
      onSubmit={(e) => {
        e.preventDefault();
        if (block !== undefined) {
          return;
        }
        detached(
          flight.run(async () => await form.handleSubmit()),
          "invoices.submit",
        );
      }}
    >
      <DialogTitle size="sm">{t("billing.invoices.editInvoice")}</DialogTitle>
      <form.Field name="invoiceNumber">
        {(field) => (
          <Field name={field.name}>
            <FieldLabel>{t("billing.invoices.invoiceNumber")}</FieldLabel>
            <Input
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value)}
              value={field.state.value}
            />
            <FieldError />
          </Field>
        )}
      </form.Field>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <form.Field name="invoiceDate">
          {(field) => (
            <Field name={field.name}>
              <Label id={`${id}-invoiceDate`} render={<span />}>
                {t("billing.invoices.invoiceDate")}
              </Label>
              <DatePickerPopover
                day="organization"
                labelledBy={`${id}-invoiceDate`}
                onChange={(val) => field.handleChange(val ?? "")}
                value={field.state.value}
                yearlessDate="latest"
                variant="field"
              />
              <FieldError />
            </Field>
          )}
        </form.Field>
        <form.Field name="dueDate">
          {(field) => (
            <Field name={field.name}>
              <Label id={`${id}-dueDate`} render={<span />}>
                {t("billing.invoices.dueDate")}
              </Label>
              <DatePickerPopover
                day="organization"
                labelledBy={`${id}-dueDate`}
                onChange={(val) => field.handleChange(val ?? "")}
                value={field.state.value}
                yearlessDate="next"
                variant="field"
              />
              <FieldError />
            </Field>
          )}
        </form.Field>
      </div>
      <form.Field name="reference">
        {(field) => (
          <Field name={field.name}>
            <FieldLabel>{t("common.reference")}</FieldLabel>
            <Input
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value)}
              value={field.state.value}
            />
            <FieldError />
          </Field>
        )}
      </form.Field>
      <form.Field name="currency">
        {(field) => (
          <Field name={field.name}>
            <FieldLabel>{t("common.currency")}</FieldLabel>
            <Input
              dir="ltr"
              maxLength={CURRENCY_CODE_LENGTH}
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value.toUpperCase())}
              value={field.state.value}
            />
            <FieldError />
          </Field>
        )}
      </form.Field>
      <form.Field name="notes">
        {(field) => (
          <Field name={field.name}>
            <FieldLabel>{t("common.notes")}</FieldLabel>
            <Textarea
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value)}
              rows={3}
              value={field.state.value}
            />
            <FieldError />
          </Field>
        )}
      </form.Field>
      <InvoiceBlockNotice />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} type="button" variant="ghost">
          {t("common.cancel")}
        </Button>
        <InvoiceActionButton loading={flight.pending} type="submit">
          {t("common.save")}
        </InvoiceActionButton>
      </div>
    </Form>
  );
};
