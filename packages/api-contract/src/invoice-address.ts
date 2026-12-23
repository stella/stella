import type { ContactAddress, ContactBillingAddress } from "./contact-write";

/** Every part of a billing address, in the order a form asks for them. */
export const BILLING_ADDRESS_FIELDS = [
  "line1",
  "line2",
  "city",
  "postalCode",
  "state",
  "country",
] as const satisfies readonly (keyof ContactBillingAddress)[];
export type BillingAddressField = keyof ContactBillingAddress;

/** The parts an issued invoice must carry to find a party, in every format. */
export const INVOICE_ADDRESS_FIELDS = ["line1", "city", "country"] as const;
export type InvoiceAddressField = (typeof INVOICE_ADDRESS_FIELDS)[number];

type InvoiceAddress = Partial<
  Record<InvoiceAddressField, string | null | undefined>
>;

/** What an address still lacks before an invoice can be issued with it. */
export const missingInvoiceAddressFields = (
  address: InvoiceAddress,
): InvoiceAddressField[] =>
  INVOICE_ADDRESS_FIELDS.filter((field) => !address[field]?.trim());

type ContactAddresses = {
  billingAddress: ContactBillingAddress | null;
  addresses: readonly ContactAddress[] | null;
};

const hasAnyPart = (address: ContactBillingAddress): boolean =>
  BILLING_ADDRESS_FIELDS.some((field) => Boolean(address[field]?.trim()));

/** The billing address as stored on the contact, however much of it is filled
 *  in; undefined when no part is. */
export const billingAddressOf = ({
  billingAddress,
}: Pick<ContactAddresses, "billingAddress">):
  ContactBillingAddress | undefined =>
  billingAddress !== null && hasAnyPart(billingAddress)
    ? billingAddress
    : undefined;

/** The address invoices use for a contact without a billing address: its
 *  billing-type address, else its primary address. */
export const otherInvoiceAddressOf = ({
  addresses,
}: Pick<ContactAddresses, "addresses">): ContactBillingAddress | undefined => {
  const filled = addresses?.filter(hasAnyPart);
  return (
    filled?.find((entry) => entry.type === "billing") ??
    filled?.find((entry) => entry.isPrimary) ??
    filled?.at(0)
  );
};

/**
 * The address a contact's invoices are made out to. A billing address with a
 * part missing is still the one meant: it is never completed from, or replaced
 * by, another address, and `missingInvoiceAddressFields` says what it lacks.
 */
export const invoiceAddressOf = (
  contact: ContactAddresses,
): ContactBillingAddress | undefined =>
  billingAddressOf(contact) ?? otherInvoiceAddressOf(contact);

/** The address columns an invoice copies from its buyer. */
export const INVOICE_BUYER_ADDRESS_FIELDS = [
  "buyerAddressLine1",
  "buyerAddressLine2",
  "buyerCity",
  "buyerPostalCode",
  "buyerCountry",
] as const;
export type InvoiceBuyerAddressField =
  (typeof INVOICE_BUYER_ADDRESS_FIELDS)[number];

type InvoiceBuyerParty = {
  buyerName: string | null;
  buyerRegistrationId: string | null;
};

type TakesClientAddressOptions = {
  invoice: InvoiceBuyerParty & Record<InvoiceBuyerAddressField, string | null>;
  /** The client as an invoice made out to it now would name it. */
  client: InvoiceBuyerParty;
};

/**
 * Whether issuing a draft copies its client's address: only when the draft has
 * no part of one, and still names that client. A draft made out to somebody
 * else, or with an address of its own, keeps what it says.
 */
export const invoiceTakesClientAddress = ({
  invoice,
  client,
}: TakesClientAddressOptions): boolean =>
  INVOICE_BUYER_ADDRESS_FIELDS.every((field) => !invoice[field]?.trim()) &&
  (invoice.buyerName === client.buyerName ||
    (invoice.buyerRegistrationId !== null &&
      invoice.buyerRegistrationId === client.buyerRegistrationId));
