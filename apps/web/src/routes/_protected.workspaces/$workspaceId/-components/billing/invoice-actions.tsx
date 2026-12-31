import { useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  CheckIcon,
  EditIcon,
  EllipsisIcon,
  PlusIcon,
  SendIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { useIsMobile } from "@stll/ui/use-mobile";

import {
  InvoicePdfDownloadButton,
  useInvoicePdfDownload,
} from "@/components/billing/invoice-pdf-download-button";
import { onSingleClick } from "@/components/billing/single-click";
import {
  InvoiceRemovalDialogs,
  useInvoiceRemovalStep,
  WorkOnRemoval,
} from "@/features/billing/invoice-removal-action";
import {
  InvoiceActionButton,
  InvoiceTransitionButton,
  InvoiceTransitionConfirm,
  useInvoiceBlock,
} from "@/features/billing/invoice-transition";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import type {
  InvoiceDetail,
  InvoiceTransition,
} from "@/lib/workspaces/mutations/invoices";

import { AdvanceDeductionDialog } from "./advance-deduction-dialog";
import type { DeductionDetail } from "./advance-deduction-dialog";
import { CreditNoteDialog } from "./credit-note-dialog";
import { isCreditableLine } from "./credit-note-dialog.logic";
import { canDeductAdvance, listedAdvances } from "./invoice-advance-deductions";
import {
  InvoiceExportMenu,
  InvoiceExportSubmenu,
  useInvoiceExport,
} from "./invoice-export-menu";
import { canRecordInvoicePayment } from "./invoice-payments.logic";
import { canTakeInvoiceBack, ISSUED } from "./invoice-standing.logic";
import type { InvoiceStep } from "./invoice-standing.logic";

/** What the page asks or opens after a press. */
type OpenDialog =
  "mark_sent" | "void" | "deduct" | "credit_note" | "delete" | "correct";

type InvoiceActionsProps = {
  detail: DeductionDetail<InvoiceDetail>;
  grant: BillingReadGrant;
  workspaceId: string;
  transition: InvoiceTransition;
  /** What the main button does; null leaves the page without one. */
  step: InvoiceStep | null;
  /** Whether stella can email the invoice. */
  canSend: boolean;
  /** Whether the page offers the way back to draft in another place. */
  revertShown: boolean;
  hasUnsavedLineEdits: boolean;
  onEdit: () => void;
  onFinalized: () => void;
  onRecord: () => void;
  onSend: () => void;
};

/**
 * What can be done to the invoice: the document itself, the rarer actions in
 * one menu, and the step it waits for last.
 */
export const InvoiceActions = ({
  detail,
  grant,
  workspaceId,
  transition,
  step,
  canSend,
  revertShown,
  hasUnsavedLineEdits,
  onEdit,
  onFinalized,
  onRecord,
  onSend,
}: InvoiceActionsProps) => {
  const t = useTranslations();
  const { data: invoice } = detail;
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const canUpdate = usePermissions({ invoice: ["update"] });
  const canCreate = usePermissions({ invoice: ["create"] });
  const removal = useInvoiceRemovalStep(invoice.removal);
  const { status } = invoice;
  const issued = ISSUED[status];
  const canTakeBack = canUpdate && canTakeInvoiceBack(invoice);
  const deducts = canUpdate && canDeductAdvance(invoice);
  const openChange = (open: boolean) => {
    if (!open) {
      setDialog(null);
    }
  };

  const isPhone = useIsMobile();
  const mobileExport = useInvoiceExport({ workspaceId, invoiceId: invoice.id });
  const pdf = useInvoicePdfDownload({ invoiceId: invoice.id, workspaceId });
  // A phone's row has room for the menu and the main button only.
  const documentMenu: MenuAction[] = [
    {
      key: "pdf",
      offered: isPhone,
      disabled: pdf.isPending,
      label: t("templates.downloadPdf"),
      onSelect: () => pdf.mutate(),
    },
    {
      key: "edit",
      offered: isPhone && canUpdate && status === "draft",
      label: t("billing.invoices.editInvoice"),
      onSelect: onEdit,
    },
  ];
  const menu: MenuAction[] = [
    {
      key: "record",
      // The payments, once there are any, carry their own button.
      offered:
        canUpdate &&
        invoice.payments.length === 0 &&
        canRecordInvoicePayment(invoice) &&
        step !== "record_payment" &&
        step !== "record_refund",
      label:
        invoice.documentType === "credit_note"
          ? t("billing.refunds.record")
          : t("billing.invoices.payments.record"),
      onSelect: onRecord,
    },
    {
      key: "deduct",
      offered: deducts,
      label: t("billing.invoices.deduction.deductAdvance"),
      onSelect: () => setDialog("deduct"),
    },
    {
      key: "send",
      offered: canUpdate && canSend && (status === "sent" || status === "paid"),
      label: t("billing.invoices.sendByEmail"),
      onSelect: onSend,
    },
    {
      key: "mark_sent",
      offered: canUpdate && status === "finalized" && step !== "mark_sent",
      label: t("billing.invoices.markSent"),
      onSelect: () => setDialog("mark_sent"),
    },
    {
      key: "revert_to_draft",
      offered: canTakeBack && status === "finalized" && !revertShown,
      label: t("billing.revertToDraft"),
      onSelect: () =>
        detached(
          transition.run("revert_to_draft", { errorOwner: "toast" }),
          "invoices.change-status",
        ),
    },
    {
      key: "credit_note",
      offered:
        canCreate &&
        issued &&
        invoice.documentType !== "credit_note" &&
        invoice.lines.some(isCreditableLine),
      label: t("billing.invoices.issueCreditNote"),
      onSelect: () => setDialog("credit_note"),
    },
    {
      key: "correct",
      offered: removal === "correct",
      label: t("billing.invoices.removal.correctInvoice"),
      onSelect: () => setDialog("correct"),
    },
    {
      key: "void",
      offered: canTakeBack,
      label: t("billing.invoices.voidInvoice"),
      onSelect: () => setDialog("void"),
      variant: "destructive",
    },
    {
      key: "delete",
      offered: removal === "delete",
      label: t("billing.invoices.removal.deleteInvoice"),
      onSelect: () => setDialog("delete"),
      variant: "destructive",
    },
  ];

  return (
    <>
      <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
        {!isPhone && (
          <InvoiceDocumentActions
            canEdit={canUpdate && status === "draft"}
            grant={grant}
            invoiceId={invoice.id}
            issued={issued}
            onEdit={onEdit}
            workspaceId={workspaceId}
          />
        )}
        {mobileExport.dialog}
        <InvoiceMenu
          actions={menu.filter(({ offered }) => offered)}
          documentActions={documentMenu.filter(({ offered }) => offered)}
          exports={
            isPhone &&
            issued && <InvoiceExportSubmenu exportFile={mobileExport} />
          }
        />
        {step !== null && (
          <InvoiceStepButton
            blockedReason={
              hasUnsavedLineEdits
                ? t("billing.invoices.unsavedLineEdits")
                : undefined
            }
            key={step}
            onFinalized={onFinalized}
            onMarkSent={() => setDialog("mark_sent")}
            onRecord={onRecord}
            onSend={onSend}
            step={step}
            transition={transition}
          />
        )}
      </div>
      <InvoiceTransitionConfirm
        action="send"
        confirmLabel={t("billing.invoices.markSent")}
        description={t("billing.invoices.markSentConsequence")}
        onOpenChange={openChange}
        open={dialog === "mark_sent"}
        title={t("billing.invoices.markSentTitle")}
        transition={transition}
      />
      <InvoiceTransitionConfirm
        action="void"
        confirmLabel={t("billing.invoices.voidInvoice")}
        description={
          <>
            {t("billing.invoices.confirmVoid")}
            <span className="mt-2 block">
              <WorkOnRemoval work={invoice.workOnRemoval} />
            </span>
          </>
        }
        onOpenChange={openChange}
        open={dialog === "void"}
        title={t("billing.invoices.voidTitle")}
        transition={transition}
      />
      {deducts && (
        <AdvanceDeductionDialog
          advances={listedAdvances(invoice.deductibleAdvances)}
          detail={detail}
          grant={grant}
          onOpenChange={openChange}
          open={dialog === "deduct"}
          workspaceId={workspaceId}
        />
      )}
      {/* Outlives its action: a read that shows every line credited must not
          close the dialog before it opens the new draft. */}
      <CreditNoteDialog
        invoice={invoice}
        onOpenChange={openChange}
        open={dialog === "credit_note"}
        workspaceId={workspaceId}
      />
      <InvoiceRemovalDialogs
        invoice={invoice}
        onClose={() => setDialog(null)}
        open={dialog === "delete" || dialog === "correct" ? dialog : null}
        workspaceId={workspaceId}
      />
    </>
  );
};

type InvoiceDocumentActionsProps = Pick<
  InvoiceActionsProps,
  "grant" | "onEdit" | "workspaceId"
> & {
  canEdit: boolean;
  invoiceId: InvoiceActionsProps["detail"]["data"]["id"];
  issued: boolean;
};

/** The document itself: a phone keeps these in its menu. */
const InvoiceDocumentActions = ({
  canEdit,
  grant,
  invoiceId,
  issued,
  onEdit,
  workspaceId,
}: InvoiceDocumentActionsProps) => {
  const t = useTranslations();
  return (
    <>
      <InvoicePdfDownloadButton
        invoiceId={invoiceId}
        workspaceId={workspaceId}
      />
      {issued && (
        <InvoiceExportMenu
          grant={grant}
          invoiceId={invoiceId}
          workspaceId={workspaceId}
        />
      )}
      {canEdit && (
        <InvoiceActionButton onClick={onEdit} size="sm" variant="outline">
          <EditIcon className="size-3.5" />
          {t("billing.invoices.editInvoice")}
        </InvoiceActionButton>
      )}
    </>
  );
};

type MenuAction = {
  key: string;
  offered: boolean;
  disabled?: boolean;
  label: string;
  onSelect: () => void;
  variant?: "destructive";
};

type InvoiceMenuProps = {
  actions: readonly MenuAction[];
  /** What a phone's row has no room for: the document itself. */
  documentActions: readonly MenuAction[];
  exports: ReactNode;
};

const menuItem = ({ disabled, key, label, onSelect, variant }: MenuAction) => (
  <MenuItem
    disabled={disabled === true}
    key={key}
    onClick={onSelect}
    variant={variant ?? "default"}
  >
    {label}
  </MenuItem>
);

const InvoiceMenu = ({
  actions,
  documentActions,
  exports,
}: InvoiceMenuProps) => {
  const t = useTranslations();
  const block = useInvoiceBlock();
  return (
    actions.length + documentActions.length > 0 && (
      <Menu>
        <MenuTrigger
          render={
            <Button
              aria-label={t("common.actions")}
              disabled={block !== undefined}
              disabledReason={block}
              size="icon-sm"
              variant="outline"
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          {documentActions.map(menuItem)}
          {exports}
          {documentActions.length > 0 && actions.length > 0 && (
            <MenuSeparator />
          )}
          {actions.map(menuItem)}
        </MenuPopup>
      </Menu>
    )
  );
};

type InvoiceStepButtonProps = {
  step: InvoiceStep;
  transition: InvoiceTransition;
  blockedReason: string | undefined;
  onFinalized: () => void;
  onMarkSent: () => void;
  onRecord: () => void;
  onSend: () => void;
};

const InvoiceStepButton = ({
  step,
  transition,
  blockedReason,
  onFinalized,
  onMarkSent,
  onRecord,
  onSend,
}: InvoiceStepButtonProps) => {
  const t = useTranslations();
  switch (step) {
    case "finalize":
      return (
        <InvoiceTransitionButton
          action="finalize"
          blockedReason={blockedReason}
          onDone={onFinalized}
          size="sm"
          transition={transition}
        >
          <CheckIcon className="size-3.5" />
          {t(
            transition.paymentReview
              ? "billing.invoiceComposer.issueInvoice"
              : "billing.invoices.finalize",
          )}
        </InvoiceTransitionButton>
      );
    case "send":
      return (
        <InvoiceActionButton onClick={onSingleClick(onSend)} size="sm">
          <SendIcon className="size-3.5" />
          {t("billing.invoices.send")}
        </InvoiceActionButton>
      );
    case "mark_sent":
      return (
        <InvoiceActionButton onClick={onSingleClick(onMarkSent)} size="sm">
          <CheckIcon className="size-3.5" />
          {t("billing.invoices.markSent")}
        </InvoiceActionButton>
      );
    case "record_payment":
    case "record_refund":
      return (
        <InvoiceActionButton onClick={onSingleClick(onRecord)} size="sm">
          <PlusIcon className="size-3.5" />
          {step === "record_refund"
            ? t("billing.refunds.record")
            : t("billing.invoices.payments.record")}
        </InvoiceActionButton>
      );
    default:
      step satisfies never;
      return panic("Unknown invoice step");
  }
};
