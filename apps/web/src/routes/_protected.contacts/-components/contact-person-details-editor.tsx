import { useTranslations } from "use-intl";

import { useDetailDraft } from "@/hooks/use-detail-draft";
import {
  ContactDetailForm,
  useContactDetailForm,
} from "@/routes/_protected.contacts/-components/contact-detail-draft";
import { DetailSection } from "@/routes/_protected.contacts/-components/detail-section.pending";
import { PersonDetailsFields } from "@/routes/_protected.contacts/-components/person-details-fields";
import {
  birthDateDraft,
  parseBirthDateDraft,
} from "@/routes/_protected.contacts/-components/person-details-fields.logic";
import type { BirthDateDraft } from "@/routes/_protected.contacts/-components/person-details-fields.logic";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

const birthKey = ({ precision, year, month, day }: BirthDateDraft) =>
  year || month || day ? [precision, year, month, day].join(":") : "";

export const ContactPersonDetailsEditor = ({
  contact,
}: {
  contact: ContactData;
}) => {
  const t = useTranslations();
  const birth = useDetailDraft(birthDateDraft(contact.dateOfBirth), birthKey);
  const nationality = useDetailDraft(contact.nationalityCodes, (codes) =>
    codes.join(","),
  );
  const dateOfBirth = parseBirthDateDraft(birth.value);
  const invalid = birth.dirty && birthKey(birth.value) !== "" && !dateOfBirth;
  const form = useContactDetailForm({
    contact,
    surface: "contact-person-details",
    drafts: [
      { ...birth, label: t("common.anonymizationLabels.dateOfBirth") },
      { ...nationality, label: t("contacts.fields.nationalities") },
    ],
    problem: invalid ? t("contacts.invalidDateOfBirth") : null,
    patch: () => {
      const nationalityCodes = nationality.value;
      return birth.dirty
        ? { dateOfBirth, ...(nationality.dirty && { nationalityCodes }) }
        : { nationalityCodes };
    },
  });

  return (
    <DetailSection title={t("contacts.personalDetails")}>
      <ContactDetailForm form={form}>
        <PersonDetailsFields
          birthDate={birth.value}
          nationalityCodes={nationality.value}
          onBirthDateChange={(value) => form.change(() => birth.change(value))}
          onNationalityCodesChange={(value) =>
            form.change(() => nationality.change(value))
          }
        />
      </ContactDetailForm>
    </DetailSection>
  );
};
