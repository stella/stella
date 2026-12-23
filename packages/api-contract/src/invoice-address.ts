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

/**
 * The address a contact's invoices are made out to: its billing address when
 * it has one, else its billing-type address, else its primary address.
 */
export const invoiceAddressOf = ({
  addresses,
  billingAddress,
}: ContactAddresses): ContactBillingAddress | undefined =>
  billingAddress?.line1 !== undefined
    ? billingAddress
    : (addresses?.find((entry) => entry.type === "billing") ??
      addresses?.find((entry) => entry.isPrimary) ??
      addresses?.at(0));
