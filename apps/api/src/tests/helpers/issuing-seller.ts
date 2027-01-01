import { eq } from "drizzle-orm";

import { sellerProfiles, settlementAccounts } from "@/api/db/schema";
import { createOrganizationBackgroundDb } from "@/api/db/scoped";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  applicationRoleDatabase,
  type DriverRlsDatabase,
} from "@/api/tests/helpers/test-transaction";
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

type SellerProfileSeed = Omit<
  typeof sellerProfiles.$inferInsert,
  "id" | "organizationId"
>;

/**
 * Seeds a seller profile as its organization: the table enforces RLS even on
 * its owner, so an insert through an unscoped connection is refused.
 */
export const seedSellerProfile = async (
  database: DriverRlsDatabase,
  organizationId: SafeId<"organization">,
  seller: SellerProfileSeed,
): Promise<SafeId<"sellerProfile">> => {
  const id = createSafeId<"sellerProfile">();
  await createOrganizationBackgroundDb(
    applicationRoleDatabase(database),
    organizationId,
  )(async (tx) => {
    await tx.insert(sellerProfiles).values({ ...seller, id, organizationId });
    if (seller.iban) {
      await tx.insert(settlementAccounts).values({
        organizationId,
        sellerProfileId: id,
        label: "Operating account",
        currency: seller.defaultCurrency,
        scheme: "iban",
        iban: seller.iban,
        bic: seller.bic ?? null,
        accountNumber: seller.accountNumber ?? null,
        isDefault: true,
      });
    }
  });
  return id;
};

/**
 * Seeds the organization's default seller profile, which issuing an invoice
 * requires. Its country has no VAT currency of its own, so it adds no
 * exchange-rate or exemption rule to the invoices a test issues.
 */
export const seedIssuingSeller = async (
  database: DriverRlsDatabase,
  organizationId: SafeId<"organization">,
): Promise<SafeId<"sellerProfile">> =>
  await seedSellerProfile(database, organizationId, {
    legalName: "Kanzlei Rhein",
    ...ISSUABLE_SELLER_PARTICULARS,
    country: "DE",
    defaultCurrency: "USD",
    isDefault: true,
  });

/** Removes a seller seeded by {@link seedIssuingSeller}, once its invoices are gone. */
export const removeIssuingSeller = async (
  db: TestDatabase,
  id: SafeId<"sellerProfile">,
): Promise<void> => {
  await db.delete(sellerProfiles).where(eq(sellerProfiles.id, id));
};
