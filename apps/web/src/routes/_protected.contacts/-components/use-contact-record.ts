import { useState } from "react";

import { usePermissions } from "@/hooks/use-permissions";
import { getContactMetadata } from "@/routes/_protected.contacts/-components/contact-metadata";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";

/** Whether each part of a contact's record holds anything, per type of
 *  contact. The page shows no row or section missing here. */
const PERSON_RECORD = {
  displayName: () => true,
  prefix: ({ prefix }) => Boolean(prefix),
  firstName: ({ firstName }) => Boolean(firstName),
  middleName: ({ middleName }) => Boolean(middleName),
  lastName: ({ lastName }) => Boolean(lastName),
  suffix: ({ suffix }) => Boolean(suffix),
  personalDetails: ({ dateOfBirth, nationalityCodes }) =>
    dateOfBirth !== null || nationalityCodes.length > 0,
} as const satisfies Record<string, (contact: ContactData) => boolean>;

const ORGANIZATION_RECORD = {
  displayName: () => true,
  // The name the page already leads with says nothing a second time.
  organizationName: ({ displayName, organizationName }) =>
    Boolean(organizationName) &&
    organizationName?.trim() !== displayName.trim(),
  registrationNumber: ({ registrationNumber }) => Boolean(registrationNumber),
  taxId: ({ taxId }) => Boolean(taxId),
  vatId: ({ vatId }) => Boolean(vatId),
  vatPayer: ({ vatPayer }) => vatPayer !== null,
  billingAddress: ({ billingAddress }) => billingAddress !== null,
  bankAccounts: ({ bankAccounts }) => (bankAccounts?.length ?? 0) > 0,
  paymentTermDays: ({ paymentTermDays }) => paymentTermDays !== null,
} as const satisfies Record<string, (contact: ContactData) => boolean>;

/** Read by members who may read billing. */
const ORGANIZATION_RATES = {
  defaultHourlyRate: ({ defaultHourlyRate }) => defaultHourlyRate !== null,
  currency: ({ currency }) => Boolean(currency),
} as const satisfies Record<string, (contact: ContactData) => boolean>;

const SHARED_RECORD = {
  owners: ({ originatingAttorneyId, responsibleAttorneyId }) =>
    originatingAttorneyId !== null || responsibleAttorneyId !== null,
  customFields: (contact) =>
    (getContactMetadata(contact).customFields?.length ?? 0) > 0,
} as const satisfies Record<string, (contact: ContactData) => boolean>;

/** The parts the page shows but cannot fill in: they arrive with an import
 *  or a register, so an empty one is never offered. */
const READ_ONLY_PARTS: ReadonlySet<string> = new Set([
  "billingAddress",
  "bankAccounts",
]);

export type ContactRecordPart =
  | keyof typeof PERSON_RECORD
  | keyof typeof ORGANIZATION_RECORD
  | keyof typeof ORGANIZATION_RATES
  | keyof typeof SHARED_RECORD;

export type ContactRecord = {
  /** Whether the part stands on the page. */
  stands: (part: ContactRecordPart) => boolean;
  /** Brings the empty parts onto the page; absent when none is missing. */
  addDetails: (() => void) | undefined;
};

/** Every part of either type; `canReadBilling` and the type narrow it. */
const heldParts = (contact: ContactData): string[] =>
  Object.entries({
    ...PERSON_RECORD,
    ...ORGANIZATION_RECORD,
    ...ORGANIZATION_RATES,
    ...SHARED_RECORD,
  }).flatMap(([part, holds]) => (holds(contact) ? [part] : []));

/**
 * Which parts of the contact's record stand on the page: the ones that hold
 * something and, once asked for, the empty ones. For who may edit, a part
 * that held something once stays until the page is left: clearing the value,
 * or a colleague clearing it, never takes the field from under the person
 * editing it. Who only reads sees what holds something now.
 */
export const useContactRecord = (contact: ContactData): ContactRecord => {
  const canEdit = useCanEditContact();
  const canReadBilling = usePermissions({ billing: ["read"] });
  const [showsEmpty, setShowsEmpty] = useState(false);
  // The route opens one page per contact, so this grows with one contact.
  const [seen, setSeen] = useState("");
  const held = heldParts(contact);
  const everHeld = new Set([...seen.split(" "), ...held]);
  const grown = [...everHeld].join(" ");
  if (seen !== grown) {
    setSeen(grown);
  }
  const parts: Record<string, unknown> =
    contact.type === "person"
      ? { ...PERSON_RECORD, ...SHARED_RECORD }
      : {
          ...ORGANIZATION_RECORD,
          ...(canReadBilling ? ORGANIZATION_RATES : {}),
          ...SHARED_RECORD,
        };

  const isEditable = (part: string) => canEdit && !READ_ONLY_PARTS.has(part);
  const holds = (part: string) =>
    part in parts &&
    (held.includes(part) || (isEditable(part) && everHeld.has(part)));
  const isOffered = (part: string) => part in parts && isEditable(part);
  const isMissing = Object.keys(parts).some(
    (part) => isOffered(part) && !holds(part),
  );
  return {
    stands: (part) => holds(part) || (showsEmpty && isOffered(part)),
    addDetails:
      isMissing && !showsEmpty ? () => setShowsEmpty(true) : undefined,
  };
};
