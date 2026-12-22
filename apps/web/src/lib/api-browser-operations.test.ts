import { expect, spyOn, test } from "bun:test";

import { createApiClient } from "@stll/api-client";
import { readContact } from "@stll/api-contract/read-contact";

import type { WebRoutes } from "@/generated/api-routes.gen";
import { getAnalytics } from "@/lib/analytics/provider";
import { browserSchemaReporting, webApiClientOptions } from "@/lib/api";

const contactClient = (
  response: Response,
  schemaValidation = webApiClientOptions.schemaValidation,
) =>
  createApiClient<WebRoutes>("https://api.example", {
    ...webApiClientOptions,
    schemaValidation,
    fetcher: async () => response,
  }).v1.contacts({ contactId: Bun.randomUUIDv7() });

test("the web client's contact path reaches the strict reader", async () => {
  for (const [response, reason] of [
    [Response.json({}), "schema"],
    [Response.json([]), "body"],
    [new Response("unavailable", { status: 503 }), "media"],
    [Response.json({}, { status: 201 }), "status"],
  ] as const) {
    const result = await contactClient(response).get();
    expect(result).toMatchObject({
      data: null,
      status: 0,
      error: {
        kind: "protocol",
        cause: {
          method: readContact.method,
          routeTemplate: readContact.path,
          httpStatus: response.status,
          reason,
        },
      },
    });
  }
});

test("declared HTTP refusals retain status, payload and retry headers", async () => {
  const value = { message: "Request declined" };
  for (const status of [401, 403, 404, 429, 503]) {
    const response = Response.json(value, {
      status,
      headers: { "Retry-After": "30" },
    });
    const result = await contactClient(response).get();
    expect(result).toMatchObject({
      status,
      data: null,
      error: { status, value },
    });
    expect(result.headers.get("Retry-After")).toBe("30");
  }
});

test("the web reporting policy preserves payloads and still rejects protocol drift", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => {},
  );
  try {
    for (const status of [200, 422]) {
      const response = Response.json({}, { status });
      const result = await contactClient(
        response,
        browserSchemaReporting,
      ).get();
      expect(result.status).toBe(status);
      // Deliberately malformed fixtures cannot inhabit the declared response type.
      const expected =
        status === 200
          ? { data: {}, error: null }
          : { data: null, error: { status, value: {} } };
      expect(
        Bun.deepEquals({ data: result.data, error: result.error }, expected),
      ).toBe(true);
      expect(capture).toHaveBeenLastCalledWith(
        expect.objectContaining({
          reason: "schema",
          httpStatus: status,
          routeTemplate: readContact.path,
        }),
        {
          fingerprintKey: "apiResponse:schema",
          scope: {
            type: "request",
            method: readContact.method,
            routeTemplate: readContact.path,
          },
        },
      );
    }
    for (const response of [
      Response.json([]),
      Response.json({}, { status: 201 }),
      new Response("unavailable", { status: 503 }),
    ]) {
      const result = await contactClient(
        response,
        browserSchemaReporting,
      ).get();
      expect(result).toMatchObject({
        status: 0,
        data: null,
        error: { kind: "protocol" },
      });
    }
    expect(capture).toHaveBeenCalledTimes(2);
  } finally {
    capture.mockRestore();
  }
});
