import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { normalizeCountry } from "@stll/agent-input/country";
import { isolatedText } from "@stll/api-contract/display-name";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ContactMark } from "@stll/ui/contact-mark";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { BanknoteIcon, PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { List, ListEmpty, ListGroupCount } from "@stll/ui/list";
import { stellaToast } from "@stll/ui/toast";

import { CappedItems } from "@/components/capped-items";
import { controlledDialog, frameDialog } from "@/components/frame-dialog";
import { usePendingTextLabel } from "@/components/pending-text";
import { RouteDocumentTitle } from "@/components/route-document-title";
import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { useDeleteContact } from "@/lib/contacts/mutations";
import { contactOptions, contactsKeys } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { describeUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import { ContactCommunicationEditor } from "@/routes/_protected.contacts/-components/contact-communication-editor";
import { ContactCustomFieldsEditor } from "@/routes/_protected.contacts/-components/contact-custom-fields-editor";
import { ContactMatterRow } from "@/routes/_protected.contacts/-components/contact-matter-row";
import { ContactNotesEditor } from "@/routes/_protected.contacts/-components/contact-notes-editor";
import { ContactOwnersEditor } from "@/routes/_protected.contacts/-components/contact-owners-editor";
import { ContactPersonDetailsEditor } from "@/routes/_protected.contacts/-components/contact-person-details-editor";
import {
  DetailRows,
  DetailSection,
} from "@/routes/_protected.contacts/-components/detail-section.pending";
import { EditableRow } from "@/routes/_protected.contacts/-components/editable-row";
import { HourlyRateRows } from "@/routes/_protected.contacts/-components/hourly-rate-rows";
import { InfoRow } from "@/routes/_protected.contacts/-components/info-row";
import type {
  ContactData,
  PartyMatter,
} from "@/routes/_protected.contacts/-components/types";
import { useContactRecord } from "@/routes/_protected.contacts/-components/use-contact-record";
import type { ContactRecord } from "@/routes/_protected.contacts/-components/use-contact-record";
import { VatPayerSelect } from "@/routes/_protected.contacts/-components/vat-payer-select";

import {
  CONTACT_IDENTITY_FIELDS,
  CONTACT_TYPE_LABEL_KEYS,
  ContactDetailHeader,
  ContactDetailShell,
  NEW_MATTER_BUTTON,
  NewMatterButtonContent,
} from "./-contact-detail.pending";

const CONTACT_ROUTE_ID = "/_protected/contacts/$contactId";

const ClientInvoiceComposer = frameDialog(async () => {
  const module =
    await import("@/routes/_protected.contacts/-components/client-invoice-composer");
  return { default: module.ClientInvoiceComposer };
}, controlledDialog("billing.numberSeries.invoice"));

const RateManagementDialog = frameDialog(async () => {
  const module = await import("@/components/billing/rate-management-dialog");
  return { default: module.RateManagementDialog };
}, controlledDialog("billing.rates.rateCards"));

const routeApi = getRouteApi(CONTACT_ROUTE_ID);
const protectedRouteApi = getRouteApi("/_protected");

const PLAUSIBLE_ICO = /^\d{8}$/u;

/** The Czech company number the ARES register can be asked for, or `null`. */
const aresCompanyId = (contact: ContactData): string | null => {
  const country = normalizeCountry(contact.billingAddress?.country);
  const ico = (contact.registrationNumber ?? "").replaceAll(/[\s-]/gu, "");
  return contact.type === "organization" &&
    country.ok &&
    country.value.alpha2 === "CZ" &&
    PLAUSIBLE_ICO.test(ico)
    ? ico
    : null;
};

type RecordSectionProps = {
  contact: ContactData;
  stands: ContactRecord["stands"];
};

/** Who the contact is on paper: the names and the register numbers. */
const IdentitySection = ({ contact, stands }: RecordSectionProps) => {
  const t = useTranslations();
  // The row labels are the pending view's, named the way it names them.
  const label = usePendingTextLabel();
  const companyId = aresCompanyId(contact);
  return (
    <DetailSection
      action={
        companyId === null ? undefined : (
          <Button
            render={
              <Link
                to="/knowledge/company-formats/$registry/$companyId"
                params={{ registry: "ares", companyId }}
                search={{ contact: contact.id }}
              />
            }
            size="sm"
            variant="ghost"
          >
            {t("contacts.create.aresTitle")}
          </Button>
        )
      }
      title={t("common.details")}
    >
      <DetailRows>
        {CONTACT_IDENTITY_FIELDS[contact.type].map(
          ({ field, labelKey }) =>
            stands(field) && (
              <EditableRow
                contact={contact}
                field={field}
                key={field}
                label={label(labelKey)}
                value={contact[field]}
              />
            ),
        )}
        {stands("registrationNumber") && (
          <EditableRow
            contact={contact}
            field="registrationNumber"
            label={t("contacts.fields.registrationNumber")}
            value={contact.registrationNumber}
          />
        )}
        {stands("taxId") && (
          <EditableRow
            contact={contact}
            field="taxId"
            label={t("common.taxId")}
            value={contact.taxId}
          />
        )}
        {stands("vatId") && (
          <EditableRow
            contact={contact}
            field="vatId"
            label={t("common.vatId")}
            value={contact.vatId}
          />
        )}
        {stands("vatPayer") && <VatPayerSelect contact={contact} />}
      </DetailRows>
    </DetailSection>
  );
};

const BillingAddress = ({
  address,
}: {
  address: NonNullable<ContactData["billingAddress"]>;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  // Stored as it was written or imported; shown by its name in the reader's
  // language wherever it names one country.
  const country = normalizeCountry(address.country);
  const alpha2 = country.ok ? country.value.alpha2 : null;
  const countryName =
    alpha2 === null
      ? address.country
      : format.displayName(alpha2, { type: "region" });
  return (
    <DetailRows>
      {address.line1 && (
        <InfoRow
          label={t("contacts.fields.billingAddressLine1")}
          value={address.line1}
        />
      )}
      {address.line2 && (
        <InfoRow
          label={t("contacts.fields.billingAddressLine2")}
          value={address.line2}
        />
      )}
      {address.city && (
        <InfoRow
          label={t("contacts.fields.billingAddressCity")}
          value={address.city}
        />
      )}
      {address.postalCode && (
        <InfoRow
          label={t("contacts.fields.billingAddressPostalCode")}
          value={address.postalCode}
        />
      )}
      {address.state && (
        <InfoRow
          label={t("contacts.fields.billingAddressState")}
          value={address.state}
        />
      )}
      {countryName && (
        <InfoRow label={t("common.country")} value={countryName} />
      )}
    </DetailRows>
  );
};

const BillingSection = ({ contact, stands }: RecordSectionProps) => {
  const t = useTranslations();
  return (
    <DetailSection title={t("contacts.billing.title")}>
      <div className="space-y-3">
        {contact.billingAddress && (
          <BillingAddress address={contact.billingAddress} />
        )}
        {contact.bankAccounts?.map((account, i) => (
          <DetailRows key={account.iban ?? account.accountNumber ?? i}>
            {account.bankName && (
              <InfoRow
                label={t("contacts.fields.bankAccountBankName")}
                value={account.bankName}
              />
            )}
            {account.iban && (
              <InfoRow
                label={t("contacts.fields.bankAccountIban")}
                value={account.iban}
              />
            )}
            {account.bic && (
              <InfoRow
                label={t("contacts.fields.bankAccountBic")}
                value={account.bic}
              />
            )}
            {account.accountNumber && (
              <InfoRow
                label={t("contacts.fields.bankAccountNumber")}
                value={account.accountNumber}
              />
            )}
          </DetailRows>
        ))}
        <DetailRows>
          {(stands("defaultHourlyRate") || stands("currency")) && (
            <HourlyRateRows contact={contact} stands={stands} />
          )}
          {stands("paymentTermDays") && (
            <EditableRow
              contact={contact}
              field="paymentTermDays"
              label={t("contacts.fields.paymentTermDays")}
              value={
                contact.paymentTermDays !== null
                  ? String(contact.paymentTermDays)
                  : null
              }
            />
          )}
        </DetailRows>
      </div>
    </DetailSection>
  );
};

/** How many of a contact's matters stand on the page before the rest is
 *  asked for. */
const MATTERS_SHOWN = 8;

type ContactMatter = PartyMatter & { isClient: boolean };

const asClientMatter = (
  matter: ContactData["clientMatters"][number],
): ContactMatter => ({
  ...matter,
  isClient: true,
  roles: [],
});

/** The contact's matters, each once: the ones it is the client on, then the
 *  ones it is a party to. */
const contactMatters = ({
  clientMatters,
  partyMatters,
}: ContactData): ContactMatter[] => {
  const matters = new Map(
    clientMatters.map((matter) => [matter.id, asClientMatter(matter)]),
  );
  for (const matter of partyMatters) {
    // Client and party on one matter is one row that says both.
    matters.set(matter.id, { ...matter, isClient: matters.has(matter.id) });
  }
  return [...matters.values()];
};

const MattersSection = ({ contact }: { contact: ContactData }) => {
  const t = useTranslations();
  const format = useFormatter();
  const matters = contactMatters(contact);
  return (
    <DetailSection
      surface="bare"
      title={
        <>
          {t("common.matters")}
          {matters.length > 0 && (
            <ListGroupCount count={format.number(matters.length)} />
          )}
        </>
      }
    >
      <List>
        <CappedItems items={matters} limit={MATTERS_SHOWN} placement="list">
          {(matter) => <ContactMatterRow key={matter.id} matter={matter} />}
        </CappedItems>
        {matters.length === 0 && (
          <ListEmpty>{t("contacts.noActiveMatters")}</ListEmpty>
        )}
      </List>
      {contact.partyCount > contact.partyMatters.length && (
        <p className="text-muted-foreground px-1 text-xs">
          {t("contacts.alsoPartyIn", {
            count: contact.partyCount - contact.partyMatters.length,
          })}
        </p>
      )}
    </DetailSection>
  );
};

/** What takes the focus in the record: a value to press, or its field. */
const RECORD_CONTROLS = "button, input, textarea";

/** The contact on record, with one button for everything still empty. */
const ContactRecordSections = ({ contact }: { contact: ContactData }) => {
  const t = useTranslations();
  const { addDetails, stands } = useContactRecord(contact);
  const recordRef = useRef<HTMLDivElement>(null);
  const controls = () => [
    ...(recordRef.current?.querySelectorAll<HTMLElement>(RECORD_CONTROLS) ??
      []),
  ];
  // The button leaves once pressed; the first field it brings takes over.
  const showEmpty = (add: () => void) => {
    const before = new Set(controls());
    flushSync(add);
    controls()
      .find((control) => !before.has(control))
      ?.focus();
  };
  const showsBilling =
    stands("billingAddress") ||
    stands("bankAccounts") ||
    stands("defaultHourlyRate") ||
    stands("currency") ||
    stands("paymentTermDays");
  return (
    <div className="contents" ref={recordRef}>
      <IdentitySection contact={contact} stands={stands} />
      {stands("personalDetails") && (
        <ContactPersonDetailsEditor contact={contact} />
      )}
      {stands("owners") && <ContactOwnersEditor contact={contact} />}
      {showsBilling && <BillingSection contact={contact} stands={stands} />}
      {stands("customFields") && (
        <ContactCustomFieldsEditor contact={contact} />
      )}
      {addDetails && (
        <Button
          className="self-start"
          onClick={() => showEmpty(addDetails)}
          size="sm"
          variant="ghost"
        >
          <PlusIcon />
          {t("contacts.addDetails")}
        </Button>
      )}
    </div>
  );
};

/** /contacts/$contactId: one contact, edited in place. */
export function ContactDetailPage() {
  const t = useTranslations();
  const contactId = routeApi.useParams({ select: (p) => p.contactId });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const activeOrganizationId = protectedRouteApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const { data: contact } = useSuspenseQuery(
    contactOptions(activeOrganizationId, contactId),
  );
  const deleteContact = useDeleteContact();
  const [invoiceComposerOpen, setInvoiceComposerOpen] = useState(false);
  const prefillAccess = usePermissionGrant(INVOICE_PREFILL_PERMISSION);
  const canCreateInvoice = prefillAccess.type === "granted";
  // The client's rate card prices its matters' time, like a matter's rates.
  const canManageRateCard = usePermissions({
    billing: ["read"],
    rate: ["read", "create"],
  });
  const [rateCardOpen, setRateCardOpen] = useState(false);
  const canCreateMatter = usePermissions({ workspace: ["create"] });
  const canDeleteContact = usePermissions({ contact: ["delete"] });
  const openCreateMatter = useCreateMatterStore((s) => s.openDialog);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const deleteBlockedDescription = t("contacts.deleteContactBlockedByMatters");

  const handleDelete = async (): Promise<DestructiveConfirmOutcome> => {
    await deleteContact.mutateAsync(
      { contactId },
      {
        onSuccess: () => {
          detached(
            (async () => {
              stellaToast.add({
                title: t("success.contactDeleted"),
                type: "success",
              });
              await queryClient.invalidateQueries({
                queryKey: contactsKeys.all,
              });
              await navigate({ to: "/contacts" });
            })(),
            "contacts.add",
          );
        },
      },
    );
    return "done";
  };

  const handleDeleteOpen = () => {
    if (contact.clientMatterCount > 0) {
      notifyUserProblem("expected", deleteBlockedDescription);
      return;
    }

    setIsDeleteOpen(true);
  };

  const menuActions: EntityAction[] = [];
  if (canManageRateCard) {
    menuActions.push({
      icon: <BanknoteIcon />,
      label: t("billing.rates.rateCard"),
      onClick: () => setRateCardOpen(true),
    });
  }
  if (canDeleteContact) {
    menuActions.push({
      icon: <Trash2Icon />,
      label: t("contacts.deleteContact"),
      onClick: handleDeleteOpen,
      separatorBefore: menuActions.length > 0,
      variant: "destructive",
    });
  }

  return (
    <>
      <RouteDocumentTitle
        routeId={CONTACT_ROUTE_ID}
        title={contact.displayName}
      />
      <ContactDetailShell
        header={
          <EntityActions
            actions={menuActions}
            disabledReason={
              deleteContact.isPending ? t("common.deleting") : undefined
            }
            label={t("common.actions")}
          >
            <ContactDetailHeader
              actions={
                <>
                  <EntityActionsButton size="sm" />
                  {canCreateInvoice && contact.clientMatters.length > 0 && (
                    <Button
                      onClick={() => setInvoiceComposerOpen(true)}
                      size="sm"
                      variant="outline"
                    >
                      {t("billing.clientComposer.title")}
                    </Button>
                  )}
                  {canCreateMatter && (
                    <Button
                      onClick={(event) =>
                        openCreateMatter({
                          opener: event.currentTarget,
                          client: {
                            id: contact.id,
                            displayName: contact.displayName,
                            type: contact.type,
                          },
                        })
                      }
                      size={NEW_MATTER_BUTTON.size}
                      variant={NEW_MATTER_BUTTON.variant}
                    >
                      <NewMatterButtonContent label={t("common.newMatter")} />
                    </Button>
                  )}
                </>
              }
              icon={
                <ContactMark
                  className="size-10 shrink-0"
                  name={contact.displayName}
                  type={contact.type}
                />
              }
              kind={t(CONTACT_TYPE_LABEL_KEYS[contact.type])}
              name={<BidiText>{contact.displayName}</BidiText>}
            />
          </EntityActions>
        }
        record={
          <>
            <ContactCommunicationEditor contact={contact} />
            <ContactRecordSections contact={contact} />
          </>
        }
        work={
          <>
            <MattersSection contact={contact} />
            <ContactNotesEditor contact={contact} />
          </>
        }
      />

      {prefillAccess.type === "granted" && invoiceComposerOpen && (
        <ClientInvoiceComposer
          clientId={contactId}
          clientName={contact.displayName}
          grant={prefillAccess.grant}
          open
          onOpenChange={setInvoiceComposerOpen}
        />
      )}
      {canManageRateCard && rateCardOpen && (
        <RateManagementDialog
          onOpenChange={setRateCardOpen}
          open
          owner={{
            scope: RATE_OWNER_SCOPE.CLIENT,
            organizationId: activeOrganizationId,
            clientId: contactId,
          }}
        />
      )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={contact.displayName}
        description={t("common.cannotBeUndone")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        loading={deleteContact.isPending}
        onConfirm={handleDelete}
        onOpenChange={setIsDeleteOpen}
        open={isDeleteOpen}
        phrase="in-title"
        title={t("contacts.deleteContactTitle", {
          name: isolatedText(contact.displayName),
        })}
      />
    </>
  );
}
