import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { missingInvoiceAddressFields } from "@stll/api-contract/invoice-address";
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
} from "@/components/billing/billing-address-fields";
import type { BillingAddressDraft } from "@/components/billing/billing-address-fields";
import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { ContactReadError } from "@/components/contact-read-error";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useUpdateContact } from "@/lib/contacts/mutations";
import { contactOptions } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { INVOICE_ISSUE_ERROR_KEYS } from "@/lib/errors/invoice-issue";
import { notifyUserProblem } from "@/lib/errors/user-toast";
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
  const { activeOrganizationId } = useAuthenticatedUser();
  const contact = useQuery(contactOptions(activeOrganizationId, contactId));
  const updateContact = useUpdateContact();
  const [edit, setEdit] = useState<BillingAddressDraft | null>(null);
  const stored =
    contact.data === undefined ? null : billingAddressDraft(contact.data);
  const draft = edit ?? stored;
  const submission = useBlockingSubmission({
    validate: () => {
      if (draft === null) {
        return false;
      }
      if (missingInvoiceAddressFields(draft).length > 0) {
        notifyUserProblem(
          "expected",
          t(INVOICE_ISSUE_ERROR_KEYS.invoice_buyer_address_missing),
        );
        return false;
      }
      return true;
    },
    onSubmit: async () => {
      if (draft === null) {
        return;
      }
      const saved = await Result.tryPromise(
        async () =>
          await updateContact.mutateAsync({
            organizationId: toSafeId<"organization">(activeOrganizationId),
            contactId: toSafeId<"contact">(contactId),
            billingAddress: billingAddressPayload(draft),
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

  let content = (
    <div aria-hidden className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {["a", "b", "c", "d", "e", "f"].map((key) => (
        <Skeleton className="h-14 w-full" key={key} />
      ))}
    </div>
  );
  if (draft !== null) {
    content = (
      <BillingAddressFields
        draft={draft}
        onChange={setEdit}
        purpose="issuing"
      />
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
      dirty={
        edit !== null &&
        stored !== null &&
        billingAddressKey(edit) !== billingAddressKey(stored)
      }
      layout="sections"
      onSubmit={submission.submit}
    >
      <DialogHeader>
        <DialogTitle>{t("contacts.fields.billingAddress")}</DialogTitle>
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
            disabled={draft === null}
            disabledReason={t(
              contact.isError ? "common.somethingWentWrong" : "common.loading",
            )}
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
