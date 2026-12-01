import { eq } from "drizzle-orm";

import { sellerProfiles } from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * The seller profile particulars every country profile can require (an
 * address, the IČO and a register entry); a test adds the country and the
 * identifiers its rule turns on.
 */
export const ISSUABLE_SELLER_PARTICULARS = {
  registrationId: "12345678",
  registerEntry: "C 12345 vedená u Městského soudu v Praze",
  addressLine1: "Vodičkova 700/30",
  city: "Praha",
} as const;

/** The buyer an issued invoice names, as an invoice row stores it. */
export const ISSUABLE_BUYER_PARTICULARS = {
  buyerName: "Zelená louka a.s.",
  buyerAddressLine1: "Masarykova 12",
  buyerCity: "Brno",
  buyerCountry: "CZ",
} as const;

/**
 * Seeds the organization's default seller profile, which issuing an invoice
 * requires. Its country has no VAT currency of its own, so it adds no
 * exchange-rate or exemption rule to the invoices a test issues.
 */
export const seedIssuingSeller = async (
  db: TestDatabase,
  organizationId: SafeId<"organization">,
): Promise<SafeId<"sellerProfile">> => {
  const id = createSafeId<"sellerProfile">();
  await db.insert(sellerProfiles).values({
    id,
    organizationId,
    legalName: "Kanzlei Rhein",
    ...ISSUABLE_SELLER_PARTICULARS,
    country: "DE",
    defaultCurrency: "USD",
    isDefault: true,
  });
  return id;
};

/** Removes a seller seeded by {@link seedIssuingSeller}, once its invoices are gone. */
export const removeIssuingSeller = async (
  db: TestDatabase,
  id: SafeId<"sellerProfile">,
): Promise<void> => {
  await db.delete(sellerProfiles).where(eq(sellerProfiles.id, id));
};
