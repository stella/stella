import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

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
import { Form } from "@stll/ui/form";
import { Skeleton } from "@stll/ui/skeleton";

import {
  billingAddressDraft,
  BillingAddressFields,
  billingAddressKey,
  billingAddressPayload,
  EMPTY_BILLING_ADDRESS,
  OtherInvoiceAddress,
  useCanEditAddress,
} from "@/components/billing/billing-address-fields";
import type { BillingAddressDraft } from "@/components/billing/billing-address-fields";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { ContactReadError } from "@/components/contact-read-error";
import { DraftConflictNotice } from "@/components/draft-conflict-notice";
import { useDetailDraft } from "@/hooks/use-detail-draft";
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
  const { activeOrganizationId } = useAuthenticatedUser();
  const contact = useQuery(contactOptions(activeOrganizationId, contactId));
  const updateContact = useUpdateContact();
  return (
    <AddressForm
      name={contact.data?.displayName ?? null}
      note={
        contact.data !== undefined && (
          <OtherInvoiceAddress contact={contact.data} />
        )
      }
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
      purpose="issuing"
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
    />
  );
};

type InvoiceAddressDialogProps = {
  workspaceId: string;
  invoice: Pick<InvoiceDetail, "id" | "buyerName" | InvoiceBuyerAddressField>;
  /** The address to start from in place of the draft's own. */
  suggested: ContactBillingAddress | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
};

/** The buyer's address of one draft, for a draft that says something other than
 *  its client's contact. It is stored on the draft alone. */
export const InvoiceAddressDialog = ({
  open,
  onOpenChange,
  ...form
}: InvoiceAddressDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    <DialogPopup>
      <InvoiceAddressForm {...form} onClose={() => onOpenChange(false)} />
    </DialogPopup>
  </Dialog>
);

type InvoiceAddressFormProps = Pick<
  InvoiceAddressDialogProps,
  "workspaceId" | "invoice" | "onSaved" | "suggested"
> & { onClose: () => void };

const InvoiceAddressForm = ({
  workspaceId,
  invoice,
  suggested,
  onSaved,
  onClose,
}: InvoiceAddressFormProps) => {
  const t = useTranslations();
  return (
    <AddressForm
      name={invoice.buyerName}
      note={null}
      onClose={onClose}
      onSave={async (address) => {
        const saved = await Result.tryPromise(
          async () =>
            await invokeCapability("invoices.update", async (request) =>
              unwrapApiResponse(
                await api
                  .invoices({
                    workspaceId: toSafeId<"workspace">(workspaceId),
                  })({ invoiceId: toSafeId<"invoice">(invoice.id) })
                  .patch(
                    {
                      buyerAddressLine1: address.line1.trim() || null,
                      buyerAddressLine2: address.line2.trim() || null,
                      buyerCity: address.city.trim() || null,
                      buyerPostalCode: address.postalCode.trim() || null,
                      buyerCountry: address.country.trim() || null,
                    },
                    request,
                  ),
              ),
            ),
        );
        if (saved.isErr()) {
          notifyUserError(saved.error.cause, t("billing.failedToSave"));
          return "refused";
        }
        await onSaved();
        return "saved";
      }}
      purpose="invoice"
      readFailure={null}
      stored={{
        line1: suggested?.line1 ?? invoice.buyerAddressLine1 ?? "",
        line2: suggested?.line2 ?? invoice.buyerAddressLine2 ?? "",
        city: suggested?.city ?? invoice.buyerCity ?? "",
        postalCode: suggested?.postalCode ?? invoice.buyerPostalCode ?? "",
        state: "",
        country: suggested?.country ?? invoice.buyerCountry ?? "",
      }}
    />
  );
};

type AddressFormProps = {
  /** Whose address it is. */
  name: string | null;
  note: ReactNode;
  /** The address as stored; null until it is read. */
  stored: BillingAddressDraft | null;
  readFailure: { error: unknown; onRetry: () => void } | null;
  purpose: "issuing" | "invoice";
  /** Stores the address, and says so itself when that is refused. */
  onSave: (address: BillingAddressDraft) => Promise<"saved" | "refused">;
  onClose: () => void;
};

const AddressForm = ({
  name,
  note,
  stored,
  readFailure,
  purpose,
  onSave,
  onClose,
}: AddressFormProps) => {
  const t = useTranslations();
  const title = t("contacts.fields.billingAddress");
  const loaded = stored !== null;
  const canEdit = useCanEditAddress(purpose);
  const address = useDetailDraft(
    stored ?? EMPTY_BILLING_ADDRESS,
    billingAddressKey,
  );
  const submission = useBlockingSubmission({
    // The fields say what they lack.
    validate: () => loaded && canEdit && !address.conflict,
    onSubmit: async () => {
      if ((await onSave(address.value)) === "saved") {
        onClose();
      }
    },
  });

  let disabledReason = t("common.loading");
  if (!canEdit) {
    disabledReason = t("contacts.billing.askAdministrator");
  } else if (address.conflict) {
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
        {note}
        <BillingAddressFields
          draft={address.value}
          onChange={address.change}
          purpose={purpose}
        />
        {/* The address saved from here arrives before the dialog closes. */}
        <DraftConflictNotice
          conflicts={
            address.conflict && !submission.pending
              ? [{ label: title, release: address.release }]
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
      dirty={address.dirty}
      layout="sections"
      onSubmit={submission.submit}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {name !== null && <UserText>{name}</UserText>}
        </DialogDescription>
      </DialogHeader>
      <BlockingFields pending={submission.pending}>
        <DialogPanel>{content}</DialogPanel>
        <DialogFooter>
          <Button onClick={onClose} type="button" variant="outline">
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!loaded || !canEdit || address.conflict}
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
