import { useTranslations } from "use-intl";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { useUpdateContact } from "@/lib/contacts/mutations";
import { DetailRow } from "@/routes/_protected.contacts/-components/detail-section.pending";
import { InfoRow } from "@/routes/_protected.contacts/-components/info-row";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";

const UNKNOWN = "unknown";
const YES = "yes";
const NO = "no";

export const VatPayerSelect = ({ contact }: { contact: ContactData }) => {
  const t = useTranslations();
  const updateContact = useUpdateContact({
    contactId: contact.id,
    changeShows: "as-notice",
  });
  const canEdit = useCanEditContact();
  let value: typeof UNKNOWN | typeof YES | typeof NO = UNKNOWN;
  if (contact.vatPayer === true) {
    value = YES;
  } else if (contact.vatPayer === false) {
    value = NO;
  }
  const labels = {
    [UNKNOWN]: t("contacts.fields.vatPayerUnknown"),
    [YES]: t("common.vatPayer"),
    [NO]: t("contacts.fields.vatPayerNo"),
  };
  if (!canEdit) {
    return (
      <InfoRow label={t("contacts.fields.vatPayer")} value={labels[value]} />
    );
  }
  const labelOf = (current: unknown) => {
    if (current === YES) {
      return labels[YES];
    }
    if (current === NO) {
      return labels[NO];
    }
    return labels[UNKNOWN];
  };

  return (
    <DetailRow align="center" label={t("contacts.fields.vatPayer")}>
      <Select
        disabled={updateContact.isPending}
        onValueChange={(next) => {
          updateContact.mutate({
            organizationId: contact.organizationId,
            contactId: contact.id,
            read: contact,
            vatPayer: next === UNKNOWN ? null : next === YES,
          });
        }}
        value={value}
      >
        <SelectTrigger
          aria-label={t("contacts.fields.vatPayer")}
          className="min-w-0 flex-1"
        >
          <SelectValue>{labelOf}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value={YES}>{labels[YES]}</SelectItem>
          <SelectItem value={NO}>{labels[NO]}</SelectItem>
          <SelectItem value={UNKNOWN}>{labels[UNKNOWN]}</SelectItem>
        </SelectPopup>
      </Select>
    </DetailRow>
  );
};
