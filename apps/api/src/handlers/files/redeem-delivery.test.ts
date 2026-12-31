import { expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { LINK_DELIVERY } from "@stll/api-contract/storage-link";

import { createRedeemDeliveryEndpoint } from "@/api/handlers/files/redeem-delivery";
import { createHttpApp } from "@/api/http/app";
import { PRIVATE_CACHE_CONTROL, responseCachePolicy } from "@/api/http/cache";
import { cors } from "@/api/http/cors";
import { routes } from "@/api/http/route";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { CORS_EXPOSED_HEADERS } from "@/api/lib/security-headers";
import { serveForTest } from "@/api/tests/helpers/test-server";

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
  await using server = serveForTest(
    createHttpApp({
      routes: routes({ [route]: { GET: createRedeemDeliveryEndpoint() } }),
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
