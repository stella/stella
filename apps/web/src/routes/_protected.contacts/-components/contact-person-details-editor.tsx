import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { useUpdateContact } from "@/lib/contacts/mutations";
import type { PersonDateOfBirth } from "@/lib/contacts/mutations";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { UTC_LONG_DATE_FORMAT } from "@/lib/relative-time";
import {
  DetailRows,
  DetailSection,
} from "@/routes/_protected.contacts/-components/detail-section.pending";
import { InfoRow } from "@/routes/_protected.contacts/-components/info-row";
import { PersonDetailsFields } from "@/routes/_protected.contacts/-components/person-details-fields";
import {
  birthDateDraft,
  parseBirthDateDraft,
} from "@/routes/_protected.contacts/-components/person-details-fields.logic";
import type { BirthDateDraft } from "@/routes/_protected.contacts/-components/person-details-fields.logic";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";

// A refresh owns untouched fields. Only a user edit can create a patch,
// and a divergent read of that same field cannot be resolved by leaving.
const useDetailDraft = <T,>(current: T, key: (value: T) => string) => {
  const [edit, setEdit] = useState<{ base: string; value: T } | null>(null);
  const latest = key(current);
  // An empty date can still carry the selected precision. Keep this UI
  // choice while the source is unchanged but never publish it as an edit.
  const active =
    edit !== null && (edit.base === latest || key(edit.value) !== edit.base)
      ? edit
      : null;
  const dirty = active !== null && key(active.value) !== latest;
  return {
    value: active === null ? current : active.value,
    dirty,
    conflict: dirty && active.base !== latest,
    change: (value: T) =>
      setEdit({
        base: dirty && key(value) !== latest ? active.base : latest,
        value,
      }),
    release: () => setEdit((pending) => (pending === edit ? null : pending)),
  };
};

const birthKey = ({ precision, year, month, day }: BirthDateDraft) =>
  year || month || day ? [precision, year, month, day].join(":") : "";

/** When and where the person is from: edited, or read by who may not. */
export const ContactPersonDetailsEditor = ({
  contact,
}: {
  contact: ContactData;
}) =>
  useCanEditContact() ? (
    <PersonDetailsEditor contact={contact} />
  ) : (
    <PersonDetailsFacts contact={contact} />
  );

/** A date known to its precision: 1990, April 1990, 5 April 1990. */
const BIRTH_DATE_FORMATS = {
  year: { year: "numeric", timeZone: "UTC" },
  month: { month: "long", year: "numeric", timeZone: "UTC" },
  day: UTC_LONG_DATE_FORMAT,
} as const satisfies Record<
  PersonDateOfBirth["precision"],
  Intl.DateTimeFormatOptions
>;

/** The date at UTC midnight; a part the record does not know is the first. */
const birthDateInstant = (date: PersonDateOfBirth): number =>
  Temporal.PlainDate.from({
    year: date.year,
    month: date.precision === "year" ? 1 : date.month,
    day: date.precision === "day" ? date.day : 1,
  }).toZonedDateTime("UTC").epochMilliseconds;

const PersonDetailsFacts = ({
  contact: { dateOfBirth, nationalityCodes },
}: {
  contact: ContactData;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <DetailSection title={t("contacts.personalDetails")}>
      <DetailRows>
        {dateOfBirth !== null && (
          <InfoRow
            label={t("common.anonymizationLabels.dateOfBirth")}
            value={format.dateTime(
              birthDateInstant(dateOfBirth),
              BIRTH_DATE_FORMATS[dateOfBirth.precision],
            )}
          />
        )}
        {nationalityCodes.length > 0 && (
          <InfoRow
            label={t("contacts.fields.nationalities")}
            value={format.list(
              nationalityCodes.map((code) =>
                format.displayName(code, { type: "region" }),
              ),
            )}
          />
        )}
      </DetailRows>
    </DetailSection>
  );
};

const PersonDetailsEditor = ({ contact }: { contact: ContactData }) => {
  const t = useTranslations();
  const updateContact = useUpdateContact({
    contactId: contact.id,
    changeShows: "beside-field",
  });
  const [scope] = useState(() => ({
    organizationId: contact.organizationId,
    contactId: contact.id,
  }));
  const birth = useDetailDraft(birthDateDraft(contact.dateOfBirth), birthKey);
  const nationality = useDetailDraft(contact.nationalityCodes, (codes) =>
    codes.join(","),
  );
  const conflict = birth.conflict || nationality.conflict;
  const dirty = birth.dirty || nationality.dirty;
  const dateOfBirth = parseBirthDateDraft(birth.value);
  const invalid = birth.dirty && birthKey(birth.value) !== "" && !dateOfBirth;
  const requiresDecision = conflict || invalid || updateContact.isError;
  const blocker = useUnsavedWork({
    surface: "contact-person-details",
    guard: "confirm-navigation",
    isDirty: dirty,
    shouldBlockNavigation: () => requiresDecision,
  });

  const submitted = useRef(false);
  const save = () => {
    if (!dirty || conflict || submitted.current) {
      return;
    }
    if (invalid) {
      notifyUserProblem("expected", t("contacts.invalidDateOfBirth"));
      return;
    }
    submitted.current = true;
    const nationalityCodes = nationality.value;
    const patch = birth.dirty
      ? { dateOfBirth, ...(nationality.dirty && { nationalityCodes }) }
      : { nationalityCodes };
    updateContact.mutate(
      { ...scope, read: contact, ...patch },
      {
        onSuccess: () => {
          birth.release();
          nationality.release();
          stellaToast.add({ title: t("contacts.saved"), type: "success" });
        },
        onError: () => {
          submitted.current = false;
        },
      },
    );
  };

  const change = <T,>(setValue: (value: T) => void, value: T) => {
    if (updateContact.isPending) {
      return;
    }
    submitted.current = false;
    if (updateContact.isError) {
      updateContact.reset();
    }
    setValue(value);
  };

  const flush = useLatestCallback(() => {
    if (!requiresDecision) {
      save();
    }
  });
  useMountEffect(() => () => flush());

  return (
    <DetailSection title={t("contacts.personalDetails")}>
      <fieldset
        disabled={updateContact.isPending}
        inert={updateContact.isPending}
      >
        <PersonDetailsFields
          birthDate={birth.value}
          nationalityCodes={nationality.value}
          onBirthDateChange={(value) => change(birth.change, value)}
          onNationalityCodesChange={(value) =>
            change(nationality.change, value)
          }
        />
      </fieldset>
      <UnsavedWorkDialog blocker={blocker} />
      {conflict && (
        <div className="flex flex-col gap-2">
          <p role="alert">
            {[
              ...(birth.conflict
                ? [t("common.anonymizationLabels.dateOfBirth")]
                : []),
              ...(nationality.conflict
                ? [t("contacts.fields.nationalities")]
                : []),
            ].join(", ")}
            . {t("errors.apiCodes.versionConflict")}{" "}
            {t("common.reloadDiscardChanges")}
          </p>
          <Button
            className="self-start"
            type="button"
            onClick={() => {
              if (birth.conflict) {
                birth.release();
              }
              if (nationality.conflict) {
                nationality.release();
              }
            }}
          >
            {t("common.reload")}
          </Button>
        </div>
      )}
      {dirty && !conflict && (
        <div className="mt-4 flex justify-end">
          <Button
            loading={updateContact.isPending}
            onClick={save}
            type="button"
          >
            {t("common.save")}
          </Button>
        </div>
      )}
    </DetailSection>
  );
};
