import type { SafeDb } from "@/api/db/safe-db";
import type { SellerLogoOwner } from "@/api/lib/billing/seller-logo/storage";

/**
 * The logo key a profile's row names, archived or not, for the prune to
 * keep: an archived profile still prints its logo on issued invoices.
 */
export const readSellerLogoKey =
  (safeDb: SafeDb, { organizationId, sellerProfileId }: SellerLogoOwner) =>
  async () =>
    (
      await safeDb(
        async (tx) =>
          await tx.query.sellerProfiles.findFirst({
            where: {
              id: { eq: sellerProfileId },
              organizationId: { eq: organizationId },
            },
            columns: { logoS3Key: true },
          }),
      )
    ).map((row) => row?.logoS3Key ?? null);
