import { useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { INVOICE_CLIENT_ADDRESS_CHANGES_VAT_CODE } from "@stll/api-contract/billing";
import {
  invoiceAddressOf,
  invoiceTakesClientAddress,
} from "@stll/api-contract/invoice-address";

import {
  BillingAddressDialog,
  InvoiceBuyerDialog,
} from "@/components/billing/billing-address-dialog";
import type { InvoiceBuyerNeed } from "@/components/billing/billing-address-dialog";
import { InvoiceActionButton } from "@/features/billing/invoice-transition";
import { useCanEditContact } from "@/hooks/use-can-edit-contact";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { contactOptions } from "@/lib/contacts/queries";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  INVOICE_ISSUE_ERROR_KEYS,
  INVOICE_ISSUE_FIXES,
} from "@/lib/errors/invoice-issue";
import type { InvoiceIssueRefusalCode } from "@/lib/errors/invoice-issue";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { invoiceVatRecalculationKey } from "@/lib/workspaces/mutations/invoices";
import type {
  InvoiceDetail,
  InvoiceTransition,
} from "@/lib/workspaces/mutations/invoices";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";

type InvoiceIssueRefusalProps = {
  invoice: InvoiceDetail;
  onEditInvoice: () => void;
  refusal: NonNullable<InvoiceTransition["issueRefusal"]>;
  workspaceId: string;
};

/** Why a draft was not issued, with the step that resolves it. */
export const InvoiceIssueRefusal = ({
  invoice,
  onEditInvoice,
  refusal: { code, clear },
  workspaceId,
}: InvoiceIssueRefusalProps) => {
  const t = useTranslations();
  return (
    <div className="flex flex-wrap items-center gap-2" role="alert">
      <span className="text-destructive text-sm">
        {t(INVOICE_ISSUE_ERROR_KEYS[code])}
      </span>
      <IssueRefusalFix
        code={code}
        invoice={invoice}
        onEditInvoice={onEditInvoice}
        onResolved={clear}
        workspaceId={workspaceId}
      />
    </div>
  );
};

type IssueRefusalFixProps = {
  code: InvoiceIssueRefusalCode;
  invoice: InvoiceDetail;
  onEditInvoice: () => void;
  /** Takes the refusal away once what it asked for is stored. */
  onResolved: () => void;
  workspaceId: string;
};

type RecalculateVatButtonProps = {
  invoiceId: string;
  onRecalculated: () => void;
  workspaceId: string;
};

const IssueRefusalFix = ({
  code,
  invoice,
  onEditInvoice,
  onResolved,
  workspaceId,
}: IssueRefusalFixProps) => {
  const t = useTranslations();
  const fix = INVOICE_ISSUE_FIXES[code];
  switch (fix.type) {
    case "settings":
      return (
        <Link className="text-sm underline underline-offset-4" to={fix.to}>
          {t(fix.labelKey)}
        </Link>
      );
    case "recalculate_vat":
      return (
        <RecalculateVatButton
          invoiceId={invoice.id}
          onRecalculated={onResolved}
          workspaceId={workspaceId}
        />
      );
    case "client_address":
      return (
        <DraftBuyerButton
          code={code}
          invoice={invoice}
          labelKey={fix.labelKey}
          need="address"
          onResolved={onResolved}
          workspaceId={workspaceId}
        />
      );
    // A stored draft keeps its own copy of the client's details, so the
    // contact does not change it.
    case "client_contact":
      return (
        <DraftBuyerButton
          code={code}
          invoice={invoice}
          labelKey="common.edit"
          need={fix.need}
          onResolved={onResolved}
          workspaceId={workspaceId}
        />
      );
    case "invoice_field":
      return fix.field === "taxable_supply_date" ? (
        <InvoiceActionButton
          onClick={onEditInvoice}
          size="sm"
          variant="outline"
        >
          {t("billing.invoices.editInvoice")}
        </InvoiceActionButton>
      ) : null;
    default:
      fix satisfies never;
      return panic("Unknown invoice issue fix");
  }
};

type DraftBuyerButtonProps = Omit<IssueRefusalFixProps, "onEditInvoice"> & {
  labelKey: TranslationKey;
  need: InvoiceBuyerNeed;
};

/**
 * Asks for a detail of the buyer where issuing reads it: on the draft itself,
 * or on the client's contact while the draft takes its address from there.
 */
const DraftBuyerButton = ({
  code,
  invoice,
  labelKey,
  need,
  onResolved,
  workspaceId,
}: DraftBuyerButtonProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { activeOrganizationId } = useAuthenticatedUser();
  const canEditContact = useCanEditContact();
  const [open, setOpen] = useState(false);
  const { clientId } = invoice;
  const contact = queryView(
    useQuery({
      ...contactOptions(activeOrganizationId, clientId ?? ""),
      enabled: clientId !== null,
    }),
  );
  // Until the client is read, only the draft's own address can rule it out.
  // The client's address form says itself when the read failed.
  const client =
    contact.type === "items"
      ? {
          buyerName: contact.items.displayName,
          buyerRegistrationId: contact.items.registrationNumber,
        }
      : invoice;
  // The VAT follows only an address the draft holds itself.
  const changesVat = code === INVOICE_CLIENT_ADDRESS_CHANGES_VAT_CODE;
  const onSaved = async () => {
    await queryClient.invalidateQueries({
      queryKey: invoicesKeys.byId(workspaceId, invoice.id),
    });
    onResolved();
  };
  return (
    <>
      <InvoiceActionButton
        onClick={() => setOpen(true)}
        size="sm"
        variant="outline"
      >
        {t(labelKey)}
      </InvoiceActionButton>
      {need === "address" &&
      clientId !== null &&
      canEditContact &&
      !changesVat &&
      invoiceTakesClientAddress({ invoice, client }) ? (
        <BillingAddressDialog
          contactId={clientId}
          onOpenChange={setOpen}
          onSaved={onSaved}
          open={open}
        />
      ) : (
        <InvoiceBuyerDialog
          invoice={invoice}
          need={need}
          onOpenChange={setOpen}
          onSaved={onSaved}
          open={open}
          suggested={
            changesVat && contact.type === "items"
              ? invoiceAddressOf(contact.items)
              : undefined
          }
          workspaceId={workspaceId}
        />
      )}
    </>
  );
};

/** Shows the new total and leaves issuing to the person. */
const RecalculateVatButton = ({
  invoiceId,
  onRecalculated,
  workspaceId,
}: RecalculateVatButtonProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const recalculate = useMutation({
    mutationKey: invoiceVatRecalculationKey(workspaceId, invoiceId),
    mutationFn: resourceMutation({
      mutation: "recalculateInvoiceVat",
      queryClient,
      mutationFn: async (target: { workspaceId: string; invoiceId: string }) =>
        await invokeCapability("invoices.update", async (request) =>
          unwrapApiResponse(
            await api
              .invoices({
                workspaceId: toSafeId<"workspace">(target.workspaceId),
              })({ invoiceId: toSafeId<"invoice">(target.invoiceId) })
              .patch({ recalculateVat: true }, request),
          ),
        ),
    }),
    onSuccess: async () => {
      // The invoice stays blocked until the new total is on the page.
      await queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      });
      onRecalculated();
    },
    onError: (error) => notifyUserError(error, t("common.somethingWentWrong")),
  });
  return (
    <InvoiceActionButton
      loading={recalculate.isPending}
      onClick={() => recalculate.mutate({ workspaceId, invoiceId })}
      size="sm"
      variant="outline"
    >
      {t("billing.invoices.recalculateVat")}
    </InvoiceActionButton>
  );
};
