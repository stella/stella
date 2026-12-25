import { Suspense, useId, useState } from "react";
import type { ReactNode } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi, Link, Navigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { CURRENCY_CODE_LENGTH } from "@stll/api-contract";
import { applyMarkupCents, timeEntryAmount } from "@stll/money";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import {
  CheckIcon,
  EditIcon,
  SendIcon,
  UndoIcon,
  XCircleIcon,
} from "@stll/ui/icons";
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

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { InvoicePdfDownloadButton } from "@/components/billing/invoice-pdf-download-button";
import { DatePickerPopover } from "@/components/date-picker-popover";
import {
  CorrectedInvoiceLink,
  InvoiceRemovalAction,
} from "@/features/billing/invoice-removal-action";
import {
  InvoiceActionButton,
  InvoiceActionGate,
  InvoiceTransitionButton,
  InvoiceTransitionNotice,
} from "@/features/billing/invoice-transition";
import { usePermissions } from "@/hooks/use-permissions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import {
  CallerFeatureGate,
  useCallerFeatureAdmission,
} from "@/lib/organization/feature-access/access";
import type { FeatureAdmission } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { toSafeId } from "@/lib/safe-id";
import {
  schemaFormOptions,
  toFormErrors,
  trimmedStringSchema,
} from "@/lib/schema";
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
import { CreditNoteDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/credit-note-dialog";
import { isCreditableLine } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/credit-note-dialog.logic";
import {
  AdvanceDeductedBySection,
  DeductAdvanceAction,
  InvoiceAdvanceDeductionsSection,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-advance-deductions";
import { InvoiceExportMenu } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-export-menu";
import { InvoiceLineEditor } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-line-editor";
import {
  InvoicePaymentsSection,
  RecordPaymentDialog,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-payments";
import {
  invoiceTakesPayments,
  isPartiallyPaid,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-payments.logic";
import {
  InvoiceSendsSection,
  SendInvoiceForm,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-sends";
import {
  InvoiceDocumentTypeBadge,
  InvoiceStatusBadge,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-status-badge";
import { PermissionGate } from "@/routes/_protected.workspaces/$workspaceId/-components/permission-gate";

import {
  InfoCell,
  InvoiceDetailBackIcon,
  InvoiceDetailBody,
  InvoiceDetailInfo,
  InvoiceDetailShell,
  InvoiceDetailSkeleton,
  InvoiceEntrySection,
  InvoiceEntryTable,
} from "./-invoice-detail.pending";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/invoices/$invoiceId",
);

export function InvoiceDetailPage() {
  const t = useTranslations();
  const { workspaceId, invoiceId } = routeApi.useParams({
    select: (p) => ({
      workspaceId: p.workspaceId,
      invoiceId: p.invoiceId,
    }),
  });

  return (
    <InvoiceDetailShell
      back={
        <Button
          aria-label={t("common.back")}
          render={
            <Link
              params={{ workspaceId }}
              to="/workspaces/$workspaceId/invoices"
            />
          }
          size="icon"
          variant="ghost"
        >
          <InvoiceDetailBackIcon />
        </Button>
      }
    >
      <Suspense fallback={<InvoiceDetailSkeleton />}>
        <PermissionGate
          denied={
            <Navigate
              params={{ workspaceId }}
              replace
              to="/workspaces/$workspaceId"
            />
          }
          pending={<InvoiceDetailSkeleton />}
          permissions={BILLING_MATTER_READ_PERMISSION}
        >
          {(grant) => (
            <InvoiceDetail
              grant={grant}
              invoiceId={invoiceId}
              workspaceId={workspaceId}
            />
          )}
        </PermissionGate>
      </Suspense>
    </InvoiceDetailShell>
  );
}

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

const showErrorToast = (error: unknown, title: string) => {
  notifyUserError(error, title);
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
  grant,
  workspaceId,
  invoiceId,
}: {
  grant: BillingReadGrant;
  workspaceId: string;
  invoiceId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const [editOpen, setEditOpen] = useState(false);
  const [sendDialog, setSendDialog] = useState<SendDialogState>({
    type: "closed",
  });
  const [recordPaymentOpen, setRecordPaymentOpen] = useState(false);
  const canUpdateInvoice = usePermissions({ invoice: ["update"] });

  const detail = useSuspenseQuery(
    invoiceByIdOptions(grant, { workspaceId, invoiceId }),
  );
  const { data: invoice } = detail;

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

  const invoiceStatus: InvoiceStatus = invoice.status;

  return (
    <GatedDetailBody transition={transition}>
      {/* Header */}
      <div className="flex items-start justify-between">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-3">
            <Heading level={2} variant="section">
              {invoice.invoiceNumber ?? t("billing.invoices.statuses.draft")}
            </Heading>
            <InvoiceStatusBadge
              partiallyPaid={isPartiallyPaid(invoice)}
              settlement={invoice.settlement}
              status={invoiceStatus}
            />
            <InvoiceDocumentTypeBadge documentType={invoice.documentType} />
          </div>
          <InvoiceCreditLinks invoice={invoice} workspaceId={workspaceId} />
          <CorrectedInvoiceLink
            corrected={invoice.correctedInvoice}
            workspaceId={workspaceId}
          />
          <InvoiceBalance invoice={invoice} />
          {invoice.reference && (
            <p className="text-muted-foreground text-sm">{invoice.reference}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <InvoicePdfDownloadButton
            invoiceId={invoiceId}
            workspaceId={workspaceId}
          />
          {invoice.status !== "draft" && invoice.status !== "void" && (
            <InvoiceExportMenu
              grant={grant}
              invoiceId={invoiceId}
              workspaceId={workspaceId}
            />
          )}
          <IssueCreditNoteAction invoice={invoice} workspaceId={workspaceId} />
          <DeductAdvanceAction
            detail={detail}
            grant={grant}
            workspaceId={workspaceId}
          />
          <InvoiceActions
            hasUnsavedLineEdits={hasUnsavedLineEdits}
            invoiceStatus={invoiceStatus}
            onEdit={() => setEditOpen(true)}
            onSend={() => setSendDialog({ type: "open", recipients: null })}
            transition={transition}
          />
          <InvoiceRemovalAction invoice={invoice} workspaceId={workspaceId} />
        </div>
      </div>

      <InvoiceTransitionNotice transition={transition} />

      {/* Info grid */}
      <InvoiceDetailInfo>
        <InfoCell
          label={t("billing.invoices.invoiceDate")}
          value={format.dateTime(
            plainDateEpoch(invoice.invoiceDate),
            MEDIUM_DATE,
          )}
        />
        <InfoCell
          label={t("billing.invoices.dueDate")}
          value={
            invoice.dueDate === null
              ? "—"
              : format.dateTime(plainDateEpoch(invoice.dueDate), MEDIUM_DATE)
          }
        />
        <InfoCell
          label={t("billing.invoices.totalAmount")}
          value={formatCurrencyAmount(invoice.totalAmount, invoice.currency)}
        />
        {invoice.paidAt && (
          <InfoCell
            label={t("billing.invoices.paidAt")}
            value={format.dateTime(
              Temporal.Instant.from(invoice.paidAt).epochMilliseconds,
            )}
          />
        )}
      </InvoiceDetailInfo>

      {(invoiceTakesPayments(invoiceStatus) ||
        invoiceStatus === "paid" ||
        invoice.payments.length > 0) && (
        <InvoicePaymentsSection
          canUpdate={canUpdateInvoice}
          invoice={invoice}
          invoiceId={invoiceId}
          onRecord={() => setRecordPaymentOpen(true)}
          workspaceId={workspaceId}
        />
      )}
      <RecordPaymentDialog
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
        />
      )}

      {invoice.lines.length === 0 && (
        <InvoiceLegacyEntries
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

const InvoiceMatterLines = ({
  canUpdateInvoice,
  invoice,
  invoiceId,
  onLineDirtyChange,
}: {
  canUpdateInvoice: boolean;
  invoice: InvoiceData;
  invoiceId: string;
  onLineDirtyChange: (lineId: string, dirty: boolean) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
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
          <section className="rounded-lg border" key={matterId}>
            <div className="flex items-center gap-2 border-b px-4 py-3">
              <MatterIcon
                className="size-5"
                matter={{
                  id: matterId,
                  color: matter?.color ?? null,
                  name: matter?.name ?? "",
                }}
              />
              <Heading level={3} variant="label" dir="auto">
                {matter?.name ?? t("common.matter")}
              </Heading>
            </div>
            <div className="text-muted-foreground hidden gap-2 px-4 pt-3 text-xs sm:grid sm:grid-cols-[1fr_7rem_9rem_9rem]">
              <span>{t("common.description")}</span>
              <span>{t("billing.invoices.lineOverrides.quantity")}</span>
              <span>{t("billing.invoiceComposer.rate")}</span>
              <span className="text-end">{t("billing.amount")}</span>
            </div>
            {lines.map((line) => (
              <div
                key={`${line.id}:${line.description}:${line.quantity}:${line.unitPrice}`}
              >
                <InvoiceLineEditor
                  line={line}
                  workspaceId={line.workspaceId}
                  invoiceId={invoiceId}
                  currency={invoice.currency}
                  onDirtyChange={onLineDirtyChange}
                  editable={
                    invoice.status === "draft" &&
                    invoice.finalizedAt === null &&
                    line.source !== "credited_line" &&
                    canUpdateInvoice
                  }
                />
                {line.creditedById !== null && (
                  <p className="text-muted-foreground px-4 pb-2 text-xs">
                    {t("billing.invoices.creditedInFull")}
                  </p>
                )}
              </div>
            ))}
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
                  className="bg-foreground h-full"
                  style={{
                    width: `${Math.max(0, Math.min(100, share * 100))}%`,
                  }}
                />
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
};

/** An issued invoice or advance can be corrected by a credit note. */
const IssueCreditNoteAction = ({
  invoice,
  workspaceId,
}: {
  invoice: InvoiceData;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const canCreateInvoice = usePermissions({ invoice: ["create"] });
  const issued =
    invoice.status === "finalized" ||
    invoice.status === "sent" ||
    invoice.status === "paid";
  const offered =
    canCreateInvoice &&
    issued &&
    invoice.documentType !== "credit_note" &&
    invoice.lines.some(isCreditableLine);
  return (
    <>
      {offered && (
        <InvoiceActionButton
          onClick={() => setOpen(true)}
          size="sm"
          variant="outline"
        >
          <UndoIcon className="size-3.5" />
          {t("billing.invoices.issueCreditNote")}
        </InvoiceActionButton>
      )}
      {/* Outlives its button: a read that shows every line credited must not
          close the dialog before it opens the new draft. */}
      <CreditNoteDialog
        invoice={invoice}
        onOpenChange={setOpen}
        open={open}
        workspaceId={workspaceId}
      />
    </>
  );
};

const InvoiceBalance = ({ invoice }: { invoice: InvoiceData }) => {
  const t = useTranslations();
  return (
    <>
      {invoice.refundedAmount > 0 && (
        <p className="text-muted-foreground text-sm tabular-nums">
          {t("billing.refunds.summary", {
            amount: formatCurrencyAmount(
              invoice.refundedAmount,
              invoice.currency,
            ),
          })}
        </p>
      )}
      {invoice.documentType !== "credit_note" &&
        (invoiceTakesPayments(invoice.status) || invoice.status === "paid") && (
          <p className="text-muted-foreground text-sm tabular-nums">
            {t("billing.invoices.payments.outstandingAmount", {
              amount: formatCurrencyAmount(
                invoice.outstandingAmount,
                invoice.currency,
              ),
            })}
          </p>
        )}
      {invoice.settlement.kind === "overpaid" && (
        <p className="text-muted-foreground text-sm tabular-nums">
          {t("billing.invoices.payments.refundAmount", {
            amount: formatCurrencyAmount(
              invoice.settlement.refundAmount,
              invoice.currency,
            ),
          })}
        </p>
      )}
    </>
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
          {credit.invoiceNumber ?? t("billing.invoices.statuses.draft")}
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
    <DestructiveConfirm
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
  onRemoveEntry,
  onRemoveExpense,
}: {
  invoice: InvoiceData;
  onRemoveEntry: (id: string) => Promise<unknown>;
  onRemoveExpense: (id: string) => Promise<unknown>;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const invoiceStatus = invoice.status;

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
          <InvoiceEntryTable editable={invoiceStatus === "draft"}>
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
                  {format.number(entry.billedMinutes / 60, {
                    style: "unit",
                    unit: "hour",
                    unitDisplay: "short",
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  })}
                </TableCell>
                <TableCell align="end" numeric>
                  {formatCurrencyAmount(timeEntryAmount(entry), entry.currency)}
                </TableCell>
                {invoiceStatus === "draft" && (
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
        <div className="rounded-lg border">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <Heading level={3} variant="label">
              {t("billing.invoices.linkedExpenses")}
            </Heading>
          </div>
          <ScrollArea className="h-auto">
            <Table inset="card" scroll="parent">
              <TableHeader>
                <TableRow>
                  <TableHead>{t("common.matter")}</TableHead>
                  <TableHead>{t("common.date")}</TableHead>
                  <TableHead>{t("common.description")}</TableHead>
                  <TableHead align="end">{t("billing.amount")}</TableHead>
                  {invoiceStatus === "draft" && <TableHead className="w-10" />}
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
                    {invoiceStatus === "draft" && (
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
        </div>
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

const VoidInvoiceAction = ({
  transition,
}: {
  transition: InvoiceTransition;
}) => {
  const t = useTranslations("billing.invoices");
  return (
    <InvoiceTransitionButton
      action="void"
      confirmation={{
        confirmLabel: t("voidInvoice"),
        description: t("confirmVoid"),
        title: t("voidTitle"),
      }}
      size="sm"
      transition={transition}
      variant="destructive"
    >
      <XCircleIcon className="size-3.5" />
      {t("void")}
    </InvoiceTransitionButton>
  );
};

const InvoiceActions = ({
  hasUnsavedLineEdits,
  invoiceStatus,
  transition,
  onEdit,
  onSend,
}: {
  hasUnsavedLineEdits: boolean;
  invoiceStatus: InvoiceStatus;
  transition: InvoiceTransition;
  onEdit: () => void;
  onSend: () => void;
}) => {
  const t = useTranslations("billing.invoices");
  const rootT = useTranslations();
  const canUpdateInvoice = usePermissions({ invoice: ["update"] });

  switch (invoiceStatus) {
    case "draft":
      return (
        <>
          {canUpdateInvoice && (
            <InvoiceActionButton onClick={onEdit} size="sm" variant="outline">
              <EditIcon className="size-3.5" />
              {t("editInvoice")}
            </InvoiceActionButton>
          )}
          {canUpdateInvoice && (
            <InvoiceTransitionButton
              action="finalize"
              blockedReason={
                hasUnsavedLineEdits ? t("unsavedLineEdits") : undefined
              }
              size="sm"
              transition={transition}
              variant="outline"
            >
              <CheckIcon className="size-3.5" />
              {t("finalize")}
            </InvoiceTransitionButton>
          )}
        </>
      );
    case "finalized":
      return (
        <>
          {canUpdateInvoice && (
            <CallerFeatureGate feature={CALLER_FEATURE.invoiceLinks}>
              {(admission) => (
                <SendInvoiceButton
                  admission={admission}
                  onSend={onSend}
                  variant="outline"
                  label={t("send")}
                />
              )}
            </CallerFeatureGate>
          )}
          {canUpdateInvoice && (
            <InvoiceTransitionButton
              action="send"
              size="sm"
              transition={transition}
              variant="ghost"
            >
              <CheckIcon className="size-3.5" />
              {t("markSent")}
            </InvoiceTransitionButton>
          )}
          {canUpdateInvoice && (
            <InvoiceTransitionButton
              action="revert_to_draft"
              size="sm"
              transition={transition}
              variant="ghost"
            >
              <UndoIcon className="size-3.5" />
              {rootT("billing.revertToDraft")}
            </InvoiceTransitionButton>
          )}
          {canUpdateInvoice && <VoidInvoiceAction transition={transition} />}
        </>
      );
    // Payments are recorded in the payments section; paid follows from them.
    case "sent":
    case "paid":
      return canUpdateInvoice ? (
        <>
          <CallerFeatureGate feature={CALLER_FEATURE.invoiceLinks}>
            {(admission) => (
              <SendInvoiceButton
                admission={admission}
                onSend={onSend}
                variant="ghost"
                label={t("sendByEmail")}
              />
            )}
          </CallerFeatureGate>
          <VoidInvoiceAction transition={transition} />
        </>
      ) : null;
    case "void":
      return null;
    default:
      return null;
  }
};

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
            showErrorToast(
              toAPIError(response.error),
              t("billing.failedToSave"),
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
      <div className="grid grid-cols-2 gap-3">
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
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} type="button" variant="ghost">
          {t("common.cancel")}
        </Button>
        <Button loading={flight.pending} type="submit">
          {t("common.save")}
        </Button>
      </div>
    </Form>
  );
};

const SendInvoiceButton = ({
  onSend,
  variant,
  label,
}: {
  admission: FeatureAdmission<"invoice-links">;
  onSend: () => void;
  variant: "outline" | "ghost";
  label: string;
}) => (
  <InvoiceActionButton onClick={onSend} size="sm" variant={variant}>
    <SendIcon className="size-3.5" />
    {label}
  </InvoiceActionButton>
);
