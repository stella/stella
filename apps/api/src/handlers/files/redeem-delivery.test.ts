import { expect, mock, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { LINK_DELIVERY } from "@stll/api-contract/storage-link";

import { createRedeemDeliveryEndpoint } from "@/api/handlers/files/redeem-delivery";
import { createHttpApp } from "@/api/http/app";
import { PRIVATE_CACHE_CONTROL, responseCachePolicy } from "@/api/http/cache";
import { createResponseSet } from "@/api/http/context";
import { cors } from "@/api/http/cors";
import { routes } from "@/api/http/route";
import { toSafeId } from "@/api/lib/branded-types";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { readOwnedFileDelivery } from "@/api/lib/file-delivery/owned-source";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { CORS_EXPOSED_HEADERS } from "@/api/lib/security-headers";
import { serveForTest } from "@/api/tests/helpers/test-server";
import {
  createScopedDbMock,
  selectDeliveryReader,
} from "@/api/tests/scoped-db-mock";

const route = "/v1/file-content/delivery/:grant";

test("a delivery grant hands a fetch its signed URL and redirects a normal download", async () => {
  const signedUrl = "https://storage.example.test/template?signature=signed";
  const delivery = (
    await deliverFile({
      bytes: new Uint8Array([0x50, 0x4b]),
      fileName: "agreement.docx",
      contentType: DOCX_MIME_TYPE,
      downloadUrl: signedUrl,
      expiresAt: "2099-01-01T00:00:00.000Z",
      owner: {
        userId: "user_1",
        organizationId: "org_1",
        rights: {
          permissions: { workspace: ["read"] },
          featureId: null,
          scopes: ["stella:read"],
        },
        source: {
          type: "stored",
          key: "org_1/template",
          workspaceId: null,
          requiredWorkspaceIds: [],
          keyspace: "tenant",
        },
      },
    })
  ).unwrap();
  const origin = "https://app.example.test";
  const { scopedDb } = createScopedDbMock({ select: selectDeliveryReader });
  await using server = serveForTest(
    createHttpApp({
      routes: routes({
        [route]: {
          GET: createRedeemDeliveryEndpoint({ database: () => scopedDb }),
        },
      }),
      middleware: [
        responseCachePolicy,
        cors({
          isAllowedOrigin: (value) => value === origin,
          methods: ["GET"],
          allowedHeaders: [],
          exposedHeaders: CORS_EXPOSED_HEADERS,
          maxAgeSeconds: 60,
        }),
      ],
    }),
  );
  const redirect = await server.fetch(delivery.downloadUrl);
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("cache-control")).toBe(PRIVATE_CACHE_CONTROL);
  expect(redirect.headers.get("location")).toBe(signedUrl);
  expect(redirect.headers.get("referrer-policy")).toBe("no-referrer");

  const url = new URL(delivery.downloadUrl);
  url.searchParams.set("delivery", LINK_DELIVERY.link);
  const response = await server.fetch(url.href, { headers: { origin } });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe(PRIVATE_CACHE_CONTROL);
  expect(response.headers.get("access-control-allow-origin")).toBe(origin);
  expect(
    response.headers.get("access-control-expose-headers")?.toLowerCase(),
  ).toContain("content-disposition");
  expect(response.headers.get("location")).toBeNull();
  expect(await response.json()).toEqual({
    url: signedUrl,
    expiresAt: delivery.expiresAt,
  });
});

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
        rights: {
          permissions: { workspace: ["read"] },
          featureId: null,
          scopes: ["stella:read"],
        },
        source: { type: "temporary", uploadId, workspaceId },
      },
    })
  ).unwrap();
  let allowed = true;
  const { scopedDb } = createScopedDbMock({
    select: selectDeliveryReader,
    query: {
      workspaces: {
        findMany: async () => (allowed ? [{ id: workspaceId }] : []),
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
        query: { delivery: LINK_DELIVERY.link },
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
    opener: {
      type: "request",
      authority: sessionMemberRole("owner"),
      scopes: null,
    },
    safeDb,
    signal: AbortSignal.any([]),
  });
  expect(result.isErr()).toBe(true);
  expect(lookUpDelivery).toHaveBeenCalledTimes(0);
});
