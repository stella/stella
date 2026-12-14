import { afterAll, describe, expect, test } from "bun:test";

import { meRoute } from "@/api/handlers/me/routes";
import { createHttpApp } from "@/api/http/app";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { serveForTest } from "@/api/tests/helpers/test-server";

const server = serveForTest(
  createHttpApp({
    routes: meRoute,
    middleware: [errorBoundary],
  }),
);

afterAll(async () => {
  await server.stop();
});

describe("meRoute account deletion HTTP boundary", () => {
  test.each([
    ["GET", "/me/delete/pending-tasks"],
    ["POST", "/me/delete/send-otp"],
    ["POST", "/me/delete/verify"],
  ] as const)(
    "mounts %s %s and rejects unauthenticated requests with 401",
    async (method, path) => {
      const response = await server.fetch(
        new Request(`http://localhost${path}`, {
          method,
          ...(method === "POST"
            ? {
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }
            : {}),
        }),
      );
      expect(response.status).toBe(401);
    },
  );
});
