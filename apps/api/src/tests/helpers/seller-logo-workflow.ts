import { eq } from "drizzle-orm";

import { sellerProfiles } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { sellerLogoKey } from "@/api/lib/billing/seller-logo/storage";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { ISSUABLE_SELLER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";

const profile = (organizationId: SafeId<"organization">, legalName: string) => {
  const id = createSafeId<"sellerProfile">();
  const logoFormat = "png" as const;
  return {
    id,
    legalName,
    logoFormat,
    logoS3Key: sellerLogoKey({
      organizationId,
      sellerProfileId: id,
      uploadId: createSafeId<"sellerLogoUpload">(),
      format: logoFormat,
    }),
  };
};

const seedLogos = async (
  { organizationId, context, scopedRead, userId, readEvents }: BillingWorkflow,
  store: FakeS3,
) => {
  const target = profile(organizationId, "Kanzlei Rhein");
  const other = profile(organizationId, "Kanzlei Elbe");
  const profiles = [target, other];
  await scopedRead(async (tx) => {
    await tx.insert(sellerProfiles).values(
      profiles.map((issuer) => ({
        ...ISSUABLE_SELLER_PARTICULARS,
        ...issuer,
        organizationId,
        country: "DE",
        defaultCurrency: "USD",
      })),
    );
  });
  const bucket = envBase.S3_BUCKET;
  for (const issuer of profiles) {
    store.put(bucket, issuer.logoS3Key, "logo", "image/png");
  }
  const read = async () =>
    await scopedRead(async (tx) => ({
      profiles: new Set(
        await tx
          .select({
            id: sellerProfiles.id,
            legalName: sellerProfiles.legalName,
            logoS3Key: sellerProfiles.logoS3Key,
            logoFormat: sellerProfiles.logoFormat,
          })
          .from(sellerProfiles)
          .where(eq(sellerProfiles.organizationId, organizationId)),
      ),
      objects: new Set(store.objects.keys()),
      events: await readEvents(tx),
    }));
  return {
    target,
    other,
    profiles,
    context,
    read,
    userId,
    bucket,
    store,
    organizationId,
  };
};

export const withSellerLogos = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedLogos>>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "seller-profiles", async (fixture) => {
    const store = startFakeS3();
    try {
      await run(await seedLogos(fixture, store));
    } finally {
      store.stop();
    }
  });
