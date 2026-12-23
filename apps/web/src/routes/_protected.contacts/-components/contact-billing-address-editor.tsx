import { useTranslations } from "use-intl";

import {
  billingAddressDraft,
  BillingAddressFields,
  billingAddressKey,
  billingAddressPayload,
  OtherInvoiceAddress,
} from "@/components/billing/billing-address-fields";
import { useDetailDraft } from "@/hooks/use-detail-draft";
import {
  ContactDetailForm,
  useContactDetailForm,
} from "@/routes/_protected.contacts/-components/contact-detail-draft";
import { DetailSection } from "@/routes/_protected.contacts/-components/detail-section.pending";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

export const ContactBillingAddressEditor = ({
  contact,
}: {
  contact: ContactData;
}) => {
  const t = useTranslations();
  const address = useDetailDraft(
    billingAddressDraft(contact),
    billingAddressKey,
  );
  const title = t("contacts.fields.billingAddress");
  const form = useContactDetailForm({
    contact,
    surface: "contact-billing-address",
    drafts: [{ ...address, label: title }],
    problem: null,
    patch: () => ({ billingAddress: billingAddressPayload(address.value) }),
  });
  return (
    <DetailSection title={title}>
      <ContactDetailForm form={form}>
        <OtherInvoiceAddress contact={contact} />
        <BillingAddressFields
          draft={address.value}
          onChange={(value) => form.change(() => address.change(value))}
          required={false}
          storedOn="contact"
        />
      </ContactDetailForm>
    </DetailSection>
  );
};
