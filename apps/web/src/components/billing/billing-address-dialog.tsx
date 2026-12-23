import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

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
  OtherInvoiceAddress,
} from "@/components/billing/billing-address-fields";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { ContactReadError } from "@/components/contact-read-error";
import { DraftConflictNotice } from "@/components/draft-conflict-notice";
import { useCanEditContact } from "@/hooks/use-can-edit-contact";
import { useDetailDraft } from "@/hooks/use-detail-draft";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useUpdateContact } from "@/lib/contacts/mutations";
import { contactOptions } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { toSafeId } from "@/lib/safe-id";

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
      <BillingAddressForm {...form} onClose={() => onOpenChange(false)} />
    </DialogPopup>
  </Dialog>
);

type BillingAddressFormProps = Pick<
  BillingAddressDialogProps,
  "contactId" | "onSaved"
> & { onClose: () => void };

const BillingAddressForm = ({
  contactId,
  onSaved,
  onClose,
}: BillingAddressFormProps) => {
  const t = useTranslations();
  const title = t("contacts.fields.billingAddress");
  const { activeOrganizationId } = useAuthenticatedUser();
  const contact = useQuery(contactOptions(activeOrganizationId, contactId));
  const updateContact = useUpdateContact();
  const canEditContact = useCanEditContact();
  const loaded = contact.data !== undefined;
  const address = useDetailDraft(
    billingAddressDraft(contact.data ?? { billingAddress: null }),
    billingAddressKey,
  );
  const submission = useBlockingSubmission({
    // The fields say what they lack.
    validate: () => loaded && canEditContact && !address.conflict,
    onSubmit: async () => {
      const saved = await Result.tryPromise(
        async () =>
          await updateContact.mutateAsync({
            organizationId: toSafeId<"organization">(activeOrganizationId),
            contactId: toSafeId<"contact">(contactId),
            billingAddress: billingAddressPayload(address.value),
          }),
      );
      // useUpdateContact says why it was refused. The typed address stays.
      if (saved.isErr()) {
        return;
      }
      await onSaved();
      onClose();
    },
  });

  let disabledReason = t("common.loading");
  if (!canEditContact) {
    disabledReason = t("contacts.billing.askAdministrator");
  } else if (address.conflict) {
    disabledReason = t("errors.apiCodes.versionConflict");
  } else if (contact.isError) {
    disabledReason = t("common.somethingWentWrong");
  }

  let content = (
    <div aria-hidden className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {["a", "b", "c", "d", "e", "f"].map((key) => (
        <Skeleton className="h-14 w-full" key={key} />
      ))}
    </div>
  );
  if (contact.data !== undefined) {
    content = (
      <>
        <OtherInvoiceAddress contact={contact.data} />
        <BillingAddressFields
          draft={address.value}
          onChange={address.change}
          purpose="issuing"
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
  } else if (contact.isError) {
    content = (
      <ContactReadError
        error={contact.error}
        onRetry={() =>
          detached(contact.refetch(), "billing-address-dialog.refetch")
        }
      />
    );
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
          {contact.data !== undefined && (
            <UserText>{contact.data.displayName}</UserText>
          )}
        </DialogDescription>
      </DialogHeader>
      <BlockingFields pending={submission.pending}>
        <DialogPanel>{content}</DialogPanel>
        <DialogFooter>
          <Button onClick={onClose} type="button" variant="outline">
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!loaded || !canEditContact || address.conflict}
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
