import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { INVOICE_BUYER_LIMITS } from "@stll/api-contract/billing";
import type { ContactBillingAddress } from "@stll/api-contract/contact-write";
import type { InvoiceBuyerAddressField } from "@stll/api-contract/invoice-address";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { Skeleton } from "@stll/ui/skeleton";

import {
  billingAddressDraft,
  BillingAddressFields,
  billingAddressKey,
  billingAddressPayload,
  EMPTY_BILLING_ADDRESS,
  OtherInvoiceAddress,
} from "@/components/billing/billing-address-fields";
import type { BillingAddressDraft } from "@/components/billing/billing-address-fields";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { ContactReadError } from "@/components/contact-read-error";
import { DraftConflictNotice } from "@/components/draft-conflict-notice";
import { useCanEditContact } from "@/hooks/use-can-edit-contact";
import { useDetailDraft } from "@/hooks/use-detail-draft";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { useUpdateContact } from "@/lib/contacts/mutations";
import { contactOptions } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import type { InvoiceDetail } from "@/lib/workspaces/mutations/invoices";

type BillingAddressDialogProps = {
  contactId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Reads what depends on the address again; the dialog closes after it. */
  onSaved: () => Promise<void>;
};

/** The client's billing address, typed where an invoice asks for it, so what
 *  is already composed behind it stays. It is stored on the contact. */
export const BillingAddressDialog = ({
  open,
  onOpenChange,
  ...form
}: BillingAddressDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    <DialogPopup>
      <ClientAddressForm {...form} onClose={() => onOpenChange(false)} />
    </DialogPopup>
  </Dialog>
);

type ClientAddressFormProps = Pick<
  BillingAddressDialogProps,
  "contactId" | "onSaved"
> & { onClose: () => void };

const ClientAddressForm = ({
  contactId,
  onSaved,
  onClose,
}: ClientAddressFormProps) => {
  const t = useTranslations();
  const canEdit = useCanEditContact();
  const { activeOrganizationId } = useAuthenticatedUser();
  const contact = useQuery(contactOptions(activeOrganizationId, contactId));
  const updateContact = useUpdateContact();
  return (
    <BillingDetailsForm
      canEdit={canEdit}
      description={
        contact.data !== undefined && (
          <UserText>{contact.data.displayName}</UserText>
        )
      }
      draftKey={billingAddressKey}
      empty={EMPTY_BILLING_ADDRESS}
      onClose={onClose}
      onSave={async (address) => {
        const saved = await Result.tryPromise(
          async () =>
            await updateContact.mutateAsync({
              organizationId: toSafeId<"organization">(activeOrganizationId),
              contactId: toSafeId<"contact">(contactId),
              billingAddress: billingAddressPayload(address),
            }),
        );
        // useUpdateContact says why it was refused. The typed address stays.
        if (saved.isErr()) {
          return "refused";
        }
        await onSaved();
        return "saved";
      }}
      readFailure={
        contact.isError
          ? {
              error: contact.error,
              onRetry: () =>
                detached(contact.refetch(), "billing-address-dialog.refetch"),
            }
          : null
      }
      stored={
        contact.data === undefined ? null : billingAddressDraft(contact.data)
      }
      title={t("contacts.fields.billingAddress")}
    >
      {(address, change) => (
        <>
          {contact.data !== undefined && (
            <OtherInvoiceAddress contact={contact.data} />
          )}
          <BillingAddressFields
            draft={address}
            onChange={change}
            required
            storedOn="contact"
          />
        </>
      )}
    </BillingDetailsForm>
  );
};

/** What an invoice cannot be issued without. */
export type InvoiceBuyerNeed = "name" | "vat_id" | "address";

type InvoiceBuyerDialogProps = {
  workspaceId: string;
  invoice: Pick<
    InvoiceDetail,
    "id" | "buyerName" | "buyerVatId" | InvoiceBuyerAddressField
  >;
  need: InvoiceBuyerNeed;
  /** The address to start from in place of the draft's own. */
  suggested: ContactBillingAddress | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
};

/** The buyer as one draft names it, for a draft that says something other than
 *  its client's contact. It is stored on the draft alone. */
export const InvoiceBuyerDialog = ({
  open,
  onOpenChange,
  ...form
}: InvoiceBuyerDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    <DialogPopup>
      <InvoiceBuyerForm {...form} onClose={() => onOpenChange(false)} />
    </DialogPopup>
  </Dialog>
);

type InvoiceBuyerDraft = {
  name: string;
  vatId: string;
  address: BillingAddressDraft;
};

const EMPTY_INVOICE_BUYER: InvoiceBuyerDraft = {
  name: "",
  vatId: "",
  address: EMPTY_BILLING_ADDRESS,
};

const invoiceBuyerColumns = ({ name, vatId, address }: InvoiceBuyerDraft) => ({
  buyerName: name.trim() || null,
  buyerVatId: vatId.trim() || null,
  buyerAddressLine1: address.line1.trim() || null,
  buyerAddressLine2: address.line2.trim() || null,
  buyerCity: address.city.trim() || null,
  buyerPostalCode: address.postalCode.trim() || null,
  buyerCountry: address.country.trim() || null,
});

type InvoiceBuyerColumns = ReturnType<typeof invoiceBuyerColumns>;

/** Only what differs from the draft, so a detail left alone keeps its newer
 *  value, and a suggested address is stored although nobody typed it. */
const changedBuyerColumns = (
  typed: InvoiceBuyerColumns,
  stored: InvoiceBuyerColumns,
): Partial<InvoiceBuyerColumns> => ({
  ...(typed.buyerName !== stored.buyerName && { buyerName: typed.buyerName }),
  ...(typed.buyerVatId !== stored.buyerVatId && {
    buyerVatId: typed.buyerVatId,
  }),
  ...(typed.buyerAddressLine1 !== stored.buyerAddressLine1 && {
    buyerAddressLine1: typed.buyerAddressLine1,
  }),
  ...(typed.buyerAddressLine2 !== stored.buyerAddressLine2 && {
    buyerAddressLine2: typed.buyerAddressLine2,
  }),
  ...(typed.buyerCity !== stored.buyerCity && { buyerCity: typed.buyerCity }),
  ...(typed.buyerPostalCode !== stored.buyerPostalCode && {
    buyerPostalCode: typed.buyerPostalCode,
  }),
  ...(typed.buyerCountry !== stored.buyerCountry && {
    buyerCountry: typed.buyerCountry,
  }),
});

type InvoiceBuyerFormProps = Pick<
  InvoiceBuyerDialogProps,
  "workspaceId" | "invoice" | "need" | "onSaved" | "suggested"
> & { onClose: () => void };

const InvoiceBuyerForm = ({
  workspaceId,
  invoice,
  need,
  suggested,
  onSaved,
  onClose,
}: InvoiceBuyerFormProps) => {
  const t = useTranslations();
  const canEdit = usePermissions({ invoice: ["update"] });
  const save = async (buyer: InvoiceBuyerDraft) => {
    const changes = changedBuyerColumns(invoiceBuyerColumns(buyer), invoice);
    if (Object.keys(changes).length > 0) {
      const saved = await Result.tryPromise(
        async () =>
          await invokeCapability("invoices.update", async (request) =>
            unwrapApiResponse(
              await api
                .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
                  invoiceId: toSafeId<"invoice">(invoice.id),
                })
                .patch(changes, request),
            ),
          ),
      );
      if (saved.isErr()) {
        notifyUserError(saved.error.cause, t("billing.failedToSave"));
        return "refused" as const;
      }
    }
    await onSaved();
    return "saved" as const;
  };
  return (
    <BillingDetailsForm
      canEdit={canEdit}
      description={t("billing.invoices.editInvoice")}
      draftKey={(buyer) => JSON.stringify(invoiceBuyerColumns(buyer))}
      empty={EMPTY_INVOICE_BUYER}
      onClose={onClose}
      onSave={save}
      readFailure={null}
      stored={{
        name: invoice.buyerName ?? "",
        vatId: invoice.buyerVatId ?? "",
        address: {
          line1: suggested?.line1 ?? invoice.buyerAddressLine1 ?? "",
          line2: suggested?.line2 ?? invoice.buyerAddressLine2 ?? "",
          city: suggested?.city ?? invoice.buyerCity ?? "",
          postalCode: suggested?.postalCode ?? invoice.buyerPostalCode ?? "",
          state: "",
          country: suggested?.country ?? invoice.buyerCountry ?? "",
        },
      }}
      title={t("billing.invoiceComposer.buyer")}
    >
      {(buyer, change) => (
        <div className="flex flex-col gap-3">
          <fieldset
            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
            disabled={!canEdit}
          >
            <BuyerTextField
              label={t("common.name")}
              maxLength={INVOICE_BUYER_LIMITS.nameMaxChars}
              onChange={(name) => change({ ...buyer, name })}
              required={need === "name"}
              value={buyer.name}
            />
            <BuyerTextField
              label={t("common.vatId")}
              maxLength={INVOICE_BUYER_LIMITS.vatIdMaxChars}
              onChange={(vatId) => change({ ...buyer, vatId })}
              required={need === "vat_id"}
              value={buyer.vatId}
            />
          </fieldset>
          <BillingAddressFields
            draft={buyer.address}
            onChange={(address) => change({ ...buyer, address })}
            required={need === "address"}
            storedOn="invoice"
          />
        </div>
      )}
    </BillingDetailsForm>
  );
};

type BuyerTextFieldProps = {
  label: string;
  value: string;
  maxLength: number;
  required: boolean;
  onChange: (value: string) => void;
};

const BuyerTextField = ({
  label,
  value,
  maxLength,
  required,
  onChange,
}: BuyerTextFieldProps) => {
  const t = useTranslations();
  return (
    <Field
      // `required` alone takes spaces for an answer.
      validate={(typed) =>
        required && typeof typed === "string" && typed.trim() === ""
          ? t("common.required")
          : null
      }
    >
      <FieldLabel>{label}</FieldLabel>
      <Input
        maxLength={maxLength}
        onChange={(event) => onChange(event.currentTarget.value)}
        required={required}
        value={value}
      />
      <FieldError />
    </Field>
  );
};

type BillingDetailsFormProps<T> = {
  title: string;
  /** Whose details they are, or what they are stored on. */
  description: ReactNode;
  /** The details as stored; null until they are read. */
  stored: T | null;
  /** Stands in for the details until they are read. */
  empty: T;
  /** Equal for two drafts that would store the same. */
  draftKey: (draft: T) => string;
  readFailure: { error: unknown; onRetry: () => void } | null;
  canEdit: boolean;
  /** Stores the details, and says so itself when that is refused. */
  onSave: (draft: T) => Promise<"saved" | "refused">;
  onClose: () => void;
  children: (draft: T, change: (draft: T) => void) => ReactNode;
};

const BillingDetailsForm = <T,>({
  title,
  description,
  stored,
  empty,
  draftKey,
  readFailure,
  canEdit,
  onSave,
  onClose,
  children,
}: BillingDetailsFormProps<T>) => {
  const t = useTranslations();
  const loaded = stored !== null;
  const details = useDetailDraft(stored ?? empty, draftKey);
  const submission = useBlockingSubmission({
    // The fields say what they lack.
    validate: () => loaded && canEdit && !details.conflict,
    onSubmit: async () => {
      if ((await onSave(details.value)) === "saved") {
        onClose();
      }
    },
  });

  let disabledReason = t("common.loading");
  if (!canEdit) {
    disabledReason = t("contacts.billing.askAdministrator");
  } else if (details.conflict) {
    disabledReason = t("errors.apiCodes.versionConflict");
  } else if (readFailure !== null) {
    disabledReason = t("common.somethingWentWrong");
  }

  let content = (
    <div aria-hidden className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {["a", "b", "c", "d", "e", "f"].map((key) => (
        <Skeleton className="h-14 w-full" key={key} />
      ))}
    </div>
  );
  if (loaded) {
    content = (
      <>
        {children(details.value, details.change)}
        {/* What is saved from here arrives before the dialog closes. */}
        <DraftConflictNotice
          conflicts={
            details.conflict && !submission.pending
              ? [{ label: title, release: details.release }]
              : []
          }
        />
      </>
    );
  } else if (readFailure !== null) {
    content = <ContactReadError {...readFailure} />;
  }

  return (
    <Form
      aria-busy={submission.pending}
      dirty={details.dirty}
      layout="sections"
      onSubmit={submission.submit}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <BlockingFields pending={submission.pending}>
        <DialogPanel>{content}</DialogPanel>
        <DialogFooter>
          <Button onClick={onClose} type="button" variant="outline">
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!loaded || !canEdit || details.conflict}
            disabledReason={disabledReason}
            loading={submission.pending}
            type="submit"
          >
            {t("common.save")}
          </Button>
        </DialogFooter>
      </BlockingFields>
    </Form>
  );
};
