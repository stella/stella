import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import { envBase } from "@/api/env-base";
import openLogoUpload from "@/api/handlers/seller-profiles/logo/uploads/create";
import { sellerLogoUploadKey } from "@/api/lib/billing/seller-logo/storage";
import { toSafeId } from "@/api/lib/branded-types";
import { issuerSettings } from "@/api/tests/helpers/billing-settings-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  openLogoUpload,
  "an administrator's upload slot takes the logo it was opened for and changes no issuer yet, and another firm cannot open one for it",
  async (verify, fixture) => {
    const store = startFakeS3();
    try {
      const actors = await billingActors(fixture);
      const { people, request, ids } = actors;
      const { current, read: settings } = await issuerSettings(actors);
      const bytes = new TextEncoder().encode("logo");
      const contentType = "image/png";
      const input = (by: keyof typeof people) =>
        request(openLogoUpload, {
          by,
          method: "POST",
          route: "/v1/seller-profiles/:sellerProfileId/logo/uploads",
          params: { sellerProfileId: current.id },
          body: v.parse(openLogoUpload.config.body, {
            mimeType: contentType,
            size: bytes.byteLength,
            sha256Hex: sha256Hex(bytes),
          }),
        });
      const read = async () => ({
        ...(await settings()),
        objects: store.objects.size,
      });
      const before = await read();
      await expectRefusals(openLogoUpload, read, [
        { input: input("lawyer"), refusal: FORBIDDEN },
      ]);
      await verify({
        read,
        before,
        refused: input("stranger"),
        refusal: {
          code: 404,
          response: {
            code: "seller_profile_not_found",
            message: "Seller profile not found",
          },
        },
        retry: input("owner"),
        uploadSlot: {
          bytes,
          contentType,
          readStored: (uploadId) =>
            store.objects.get(
              `${envBase.S3_BUCKET}/${sellerLogoUploadKey({
                organizationId: ids.orgA,
                sellerProfileId: current.id,
                uploadId: toSafeId<"sellerLogoUpload">(uploadId),
              })}`,
            )?.bytes,
        },
        after: { ...before, objects: before.objects + 1 },
      });
    } finally {
      store.stop();
    }
  },
);
