import type { ReactNode } from "react";
import { useState } from "react";

import { useTranslations } from "use-intl";
import * as v from "valibot";

import {
  DATA_BOX_ID_LENGTH,
  STORED_DATA_BOX_ID_PATTERN,
} from "@stll/api-contract/data-box";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  InboxIcon,
  MailIcon,
  PhoneIcon,
  PlusIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { usePracticeJurisdictions } from "@/hooks/use-practice-jurisdictions";
import { normalizeOptionalArray, optionalArray } from "@/lib/arrays";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import {
  countryFeatureOffered,
  DATA_BOX_COUNTRIES,
} from "@/lib/organization/country-feature.logic";
import { AddContactMethodForm } from "@/routes/_protected.contacts/-components/add-contact-method-form";
import { useContactPatch } from "@/routes/_protected.contacts/-components/contact-caches";
import {
  EMAIL_SCHEMA,
  getContactMetadata,
} from "@/routes/_protected.contacts/-components/contact-metadata";
import {
  DetailRows,
  DetailSection,
} from "@/routes/_protected.contacts/-components/detail-section.pending";
import { EmailLink } from "@/routes/_protected.contacts/-components/email-link";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";

type ContactMethod = "email" | "phone" | "dataBox";

export const ContactCommunicationEditor = ({
  contact,
}: {
  contact: ContactData;
}) => {
  const t = useTranslations();
  const { isPending, saveContactPatch } = useContactPatch(contact);
  const canEdit = useCanEditContact();
  // The one entry being added; a refused save opens it again with its text.
  const [adding, setAdding] = useState<ContactMethod | null>(null);
  const [emailDraft, setEmailDraft] = useState("");
  const [phoneDraft, setPhoneDraft] = useState("");
  const [dataBoxDraft, setDataBoxDraft] = useState("");

  const emails = optionalArray(contact.emails);
  const phones = optionalArray(contact.phones);
  const metadata = getContactMetadata(contact);
  const dataBoxes = normalizeOptionalArray(metadata.dataBoxes);
  const practice = usePracticeJurisdictions();
  const dataBoxOffered = countryFeatureOffered({
    countries: DATA_BOX_COUNTRIES,
    practice,
    records: dataBoxes.length > 0 ? "some" : "none",
  });

  const addEmail = () => {
    const address = emailDraft.trim();
    if (!address) {
      return;
    }

    if (!v.safeParse(EMAIL_SCHEMA, address).success) {
      notifyUserProblem("expected", t("contacts.communication.invalidEmail"));
      return;
    }

    if (
      emails.some(
        (email) => email.address.toLowerCase() === address.toLowerCase(),
      )
    ) {
      notifyUserProblem("expected", t("contacts.communication.alreadyExists"));
      return;
    }

    saveContactPatch(
      {
        emails: [
          ...emails,
          {
            address,
            isPrimary: emails.length === 0,
            type: "work",
          },
        ],
      },
      () => {
        setEmailDraft(address);
        setAdding("email");
      },
    );
    setEmailDraft("");
    setAdding(null);
  };

  const addPhone = () => {
    const number = phoneDraft.trim();
    if (!number) {
      return;
    }

    if (phones.some((phone) => phone.number === number)) {
      notifyUserProblem("expected", t("contacts.communication.alreadyExists"));
      return;
    }

    saveContactPatch(
      {
        phones: [
          ...phones,
          {
            isPrimary: phones.length === 0,
            number,
            type: "office",
          },
        ],
      },
      () => {
        setPhoneDraft(number);
        setAdding("phone");
      },
    );
    setPhoneDraft("");
    setAdding(null);
  };

  const addDataBox = () => {
    const id = dataBoxDraft.trim().toLowerCase();
    if (!id) {
      return;
    }

    if (!STORED_DATA_BOX_ID_PATTERN.test(id)) {
      notifyUserProblem("expected", t("contacts.communication.invalidDataBox"));
      return;
    }

    if (dataBoxes.some((dataBox) => dataBox.id === id)) {
      notifyUserProblem("expected", t("contacts.communication.alreadyExists"));
      return;
    }

    saveContactPatch(
      {
        metadata: {
          dataBoxes: [
            ...dataBoxes,
            {
              id,
              isPrimary: dataBoxes.length === 0,
            },
          ],
        },
      },
      () => {
        setDataBoxDraft(id);
        setAdding("dataBox");
      },
    );
    setDataBoxDraft("");
    setAdding(null);
  };

  const removeEmail = (address: string) => {
    saveContactPatch({
      emails: emails.filter((email) => email.address !== address),
    });
  };

  const removePhone = (number: string) => {
    saveContactPatch({
      phones: phones.filter((phone) => phone.number !== number),
    });
  };

  const removeDataBox = (id: string) => {
    saveContactPatch({
      metadata: {
        dataBoxes: dataBoxes.filter((dataBox) => dataBox.id !== id),
      },
    });
  };

  const forms = {
    email: (
      <AddContactMethodForm
        buttonLabel={t("contacts.communication.addEmail")}
        disabled={isPending}
        inputMode="email"
        label={t("common.email")}
        onClose={() => setAdding(null)}
        onSubmit={addEmail}
        onValueChange={setEmailDraft}
        placeholder={t("contacts.communication.emailPlaceholder")}
        value={emailDraft}
      />
    ),
    phone: (
      <AddContactMethodForm
        buttonLabel={t("contacts.communication.addPhone")}
        disabled={isPending}
        inputMode="tel"
        label={t("contacts.columns.phone")}
        onClose={() => setAdding(null)}
        onSubmit={addPhone}
        onValueChange={setPhoneDraft}
        placeholder={t("contacts.communication.phonePlaceholder")}
        value={phoneDraft}
      />
    ),
    dataBox: (
      <AddContactMethodForm
        buttonLabel={t("contacts.communication.addDataBox")}
        disabled={isPending}
        label={t("contacts.communication.dataBoxPlaceholder")}
        maxLength={DATA_BOX_ID_LENGTH}
        onClose={() => setAdding(null)}
        onSubmit={addDataBox}
        onValueChange={setDataBoxDraft}
        placeholder={t("contacts.communication.dataBoxPlaceholder")}
        value={dataBoxDraft}
      />
    ),
  } as const satisfies Record<ContactMethod, ReactNode>;

  const form = canEdit && adding !== null ? forms[adding] : null;
  const hasContent =
    form !== null ||
    emails.length > 0 ||
    phones.length > 0 ||
    dataBoxes.length > 0;

  if (!canEdit && !hasContent) {
    return null;
  }
  return (
    <DetailSection
      action={
        canEdit ? (
          <Menu>
            <MenuTrigger
              render={
                <Button size="sm" variant="ghost">
                  <PlusIcon />
                  {t("common.add")}
                </Button>
              }
            />
            <MenuPopup align="end">
              <MenuItem onClick={() => setAdding("email")}>
                <MailIcon />
                {t("common.email")}
              </MenuItem>
              <MenuItem onClick={() => setAdding("phone")}>
                <PhoneIcon />
                {t("contacts.columns.phone")}
              </MenuItem>
              {dataBoxOffered && (
                <MenuItem onClick={() => setAdding("dataBox")}>
                  <InboxIcon />
                  {t("contacts.communication.dataBoxPlaceholder")}
                </MenuItem>
              )}
            </MenuPopup>
          </Menu>
        ) : undefined
      }
      title={t("contacts.communication.title")}
    >
      {hasContent ? (
        <DetailRows>
          {emails.map((email) => (
            <ContactMethodRow
              disabled={isPending}
              icon={MailIcon}
              key={email.address}
              kind={t(`contacts.emailTypes.${email.type}`)}
              name={email.address}
              onRemove={canEdit ? () => removeEmail(email.address) : undefined}
            >
              <EmailLink address={email.address} />
            </ContactMethodRow>
          ))}
          {phones.map((phone) => (
            <ContactMethodRow
              disabled={isPending}
              icon={PhoneIcon}
              key={phone.number}
              kind={t(`contacts.phoneTypes.${phone.type}`)}
              name={phone.number}
              onRemove={canEdit ? () => removePhone(phone.number) : undefined}
            >
              <BidiText className="min-w-0 break-all" direction="ltr">
                {phone.number}
              </BidiText>
            </ContactMethodRow>
          ))}
          {dataBoxes.map((dataBox) => (
            <ContactMethodRow
              disabled={isPending}
              icon={InboxIcon}
              key={dataBox.id}
              kind={t("contacts.communication.dataBoxPlaceholder")}
              name={dataBox.id}
              onRemove={canEdit ? () => removeDataBox(dataBox.id) : undefined}
            >
              <BidiText direction="ltr">{dataBox.id}</BidiText>
            </ContactMethodRow>
          ))}
          {form}
        </DetailRows>
      ) : undefined}
    </DetailSection>
  );
};

const ContactMethodRow = ({
  children,
  disabled,
  icon: Icon,
  kind,
  name,
  onRemove,
}: {
  children: ReactNode;
  disabled: boolean;
  icon: LucideIcon;
  /** What it is: an office line, a private address, a data box. */
  kind: string;
  /** The address, number or box itself, which its remove button names. */
  name: string;
  /** Absent for a reader who may not change the contact. */
  onRemove: (() => void) | undefined;
}) => {
  const t = useTranslations();

  return (
    <div className="group flex min-w-0 items-center gap-2">
      <Icon
        aria-hidden="true"
        className="text-muted-foreground size-4 shrink-0"
      />
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        {children}
        <span className="text-muted-foreground text-xs">{kind}</span>
      </div>
      {onRemove !== undefined && (
        <Button
          aria-label={t("common.removeNamed", { name })}
          className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          disabled={disabled}
          disabledReason={t("common.saving")}
          onClick={onRemove}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      )}
    </div>
  );
};
