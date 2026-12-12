import { expect, mock, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { createRedeemDeliveryEndpoint } from "@/api/handlers/files/redeem-delivery";
import { createResponseSet } from "@/api/http/context";
import { toSafeId } from "@/api/lib/branded-types";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { readOwnedFileDelivery } from "@/api/lib/file-delivery/owned-source";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const route = "/v1/file-content/delivery/:grant";

test("a generated matter delivery checks current access before opening storage", async () => {
  const organizationId = toSafeId<"organization">("org_1");
  const userId = toSafeId<"user">("user_1");
  const workspaceId = toSafeId<"workspace">(
    "00000000-0000-4000-8000-000000000001",
  );
  const uploadId = toSafeId<"fileComparisonUpload">(
    "00000000-0000-4000-8000-000000000002",
  );
  const bytes = new TextEncoder().encode("scoped bytes");
  const delivery = (
    await deliverFile({
      bytes,
      fileName: "agreement.docx",
      contentType: DOCX_MIME_TYPE,
      downloadUrl: "https://storage.example.test/object",
      expiresAt: "2099-01-01T00:00:00.000Z",
      owner: {
        organizationId,
        userId,
        source: { type: "temporary", uploadId, workspaceId },
      },
    })
  ).unwrap();
  let allowed = true;
  const { scopedDb } = createScopedDbMock({
    query: {
      workspaces: {
        findFirst: async () => (allowed ? { id: workspaceId } : undefined),
      },
    },
  });
  const database = mock(() => scopedDb);
  const openObject = mock(
    async () =>
      await Promise.resolve({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        contentLength: bytes.byteLength,
      }),
  );
  const deliver = createRedeemDeliveryEndpoint({ database, openObject });
  const path = new URL(delivery.downloadUrl).pathname;
  const grant = path.split("/").at(-1) ?? "";
  const redeem = async () =>
    await deliver.run({
      ctx: {
        request: new Request(delivery.downloadUrl),
        server: null,
        path,
        route,
        routeEntry: undefined,
        params: { grant },
        query: {},
        set: createResponseSet(),
      },
      route,
      readBody: async () => await Promise.resolve(undefined),
    });

  const response = await redeem();
  expect(response).toBeInstanceOf(Response);
  if (!(response instanceof Response)) {
    throw new TypeError("Expected the file response");
  }
  expect(response.headers.get("Location")).toBeNull();
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  expect(database).toHaveBeenCalledWith({
    organizationId,
    userId,
  });

  allowed = false;
  const revoked = await redeem();
  expect(revoked).toMatchObject({ code: 404 });
  expect(openObject).toHaveBeenCalledTimes(1);

  const lookUpDelivery = mock(
    async () => await Promise.resolve({ id: uploadId }),
  );
  const { safeDb } = createScopedDbMock({
    query: { fileComparisonUploads: { findFirst: lookUpDelivery } },
  });
  const result = await readOwnedFileDelivery({
    url: delivery.downloadUrl,
    organizationId,
    userId,
    accessibleWorkspaceIds: new Set<string>(),
    safeDb,
    signal: AbortSignal.any([]),
  });
  expect(result.isErr()).toBe(true);
  expect(lookUpDelivery).toHaveBeenCalledTimes(0);
});
