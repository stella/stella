import { afterAll, beforeAll, expect, test } from "bun:test";

import { desktopRegistryRoute } from "@/api/handlers/desktop-registry/routes";
import { createHttpApp } from "@/api/http/app";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { desktopLinkOptionsScalingScenario } from "@/api/tests/read-scaling/desktop-link-options";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

// An open test database makes the route probe run each declared read read only.
beforeAll(async () => {
  await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

test("the desktop link options read nothing from the database", async () => {
  const measured = await desktopLinkOptionsScalingScenario.measure();
  expect(measured.statements).toBe(0);
  expect(measured.transactionRoundTrips).toBe(0);
});

test("the desktop link options answer with the database read only", async () => {
  await using server = serveForTest(
    createHttpApp({ routes: desktopRegistryRoute, middleware: [] }),
  );
  const response = await server.fetch(
    new Request("http://localhost/desktop-registry/link-options"),
  );
  expect(response.status).toBe(200);
});
