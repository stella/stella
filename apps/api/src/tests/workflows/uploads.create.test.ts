import * as v from "valibot";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { entities, pendingUploads } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import openUpload from "@/api/handlers/uploads/create";
import { toSafeId } from "@/api/lib/branded-types";
import { tmpUploadKey } from "@/api/lib/uploads/runtime";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { expectRefusals, rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  openUpload,
  "a lawyer's upload slot takes the file it was opened for and adds no document yet, and a column that holds no files opens none",
  async (verify, fixture) => {
    const store = startFakeS3();
    try {
      const { people, request, ids, testDb } = await rlsActors(fixture);
      const bytes = new TextEncoder().encode("The rent is due on the first.");
      const input = (
        by: keyof typeof people,
        propertyId = ids.filePropertyA1,
      ) => {
        const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
        return request(openUpload, {
          by,
          matter,
          method: "POST",
          route: "/v1/uploads/:workspaceId/presign",
          body: v.parse(openUpload.config.body, {
            purpose: "entity_create",
            propertyId,
            name: "Lease.txt",
            mimeType: PLAIN_TEXT_MIME_TYPE,
            size: bytes.byteLength,
            sha256Hex: sha256Hex(bytes),
          }),
        });
      };
      const read = async () => ({
        documents: new Set(
          await testDb.select({ id: entities.id }).from(entities),
        ),
        reserved: await testDb
          .select({
            workspaceId: pendingUploads.workspaceId,
            userId: pendingUploads.userId,
            purposeData: pendingUploads.purposeData,
            declaredName: pendingUploads.declaredName,
            declaredSize: pendingUploads.declaredSize,
            status: pendingUploads.status,
          })
          .from(pendingUploads),
        objects: store.objects.size,
      });
      const { documents, objects } = await read();
      await testDb.delete(pendingUploads);
      await expectRefusals(openUpload, read, [
        {
          input: input("intern"),
          refusal: { code: 403, response: { message: "Forbidden" } },
        },
        {
          input: input("stranger"),
          refusal: {
            code: 400,
            response: { message: "Property not found in workspace" },
          },
        },
      ]);
      await verify({
        read,
        before: { documents, reserved: [], objects },
        refused: input("lawyer", ids.propertyA1),
        refusal: {
          code: 400,
          response: { message: "Property isn't of type file" },
        },
        retry: input("lawyer"),
        uploadSlot: {
          bytes,
          contentType: PLAIN_TEXT_MIME_TYPE,
          readStored: (uploadId) =>
            store.objects.get(
              `${envBase.S3_BUCKET}/${tmpUploadKey({
                organizationId: ids.orgA,
                workspaceId: ids.wsA1,
                uploadId: toSafeId<"pendingUpload">(uploadId),
              })}`,
            )?.bytes,
        },
        after: {
          documents,
          reserved: [
            {
              workspaceId: ids.wsA1,
              userId: people.lawyer.userId,
              purposeData: {
                type: "entity_create",
                propertyId: ids.filePropertyA1,
                parentId: null,
              },
              declaredName: "Lease.txt",
              declaredSize: bytes.byteLength,
              status: "pending",
            },
          ],
          objects: objects + 1,
        },
      });
    } finally {
      store.stop();
    }
  },
);
