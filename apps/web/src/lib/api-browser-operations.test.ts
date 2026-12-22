import { expect, test } from "bun:test";

import { createApiClient } from "@stll/api-client";
import { readContact } from "@stll/api-contract/read-contact";

import type { WebRoutes } from "@/generated/api-routes.gen";
import { webApiClientOptions } from "@/lib/api";

const contactClient = (response: Response) =>
  createApiClient<WebRoutes>("https://api.example", {
    ...webApiClientOptions,
    fetcher: async () => response,
  }).v1.contacts({ contactId: Bun.randomUUIDv7() });

test("the web client's contact path reaches the strict reader", async () => {
  for (const [response, reason] of [
    [Response.json({}), "schema"],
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
