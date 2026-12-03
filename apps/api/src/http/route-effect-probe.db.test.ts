import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { defineEndpoint } from "@/api/lib/endpoints";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: PGlite;

// timeout: builds the embedded database in full when run without a snapshot.
beforeAll(async () => {
  client = await createTestPglite();
  await client.exec("CREATE TABLE route_effect_probe_canary (id integer)");
}, 120_000);

afterAll(async () => {
  await client.close();
});

const probeApp = () =>
  createHttpApp({
    middleware: [errorBoundary],
    routes: routes({
      "/plain": {
        GET: defineEndpoint.public({ effect: "read" }, async () => {
          await client.query("SELECT count(*) FROM route_effect_probe_canary");
          return { read: true };
        }),
      },
      "/swallowed": {
        GET: defineEndpoint.public({ effect: "read" }, async () => {
          const insert = "INSERT INTO route_effect_probe_canary VALUES (1)";
          // swallow-ok: the handler under test hides its refused write and answers anyway
          await client.query(insert).catch(() => undefined);
          return { read: true };
        }),
      },
    }),
  });

test("a declared read runs read only and answers", async () => {
  await using server = serveForTest(probeApp());
  const response = await server.fetch(new Request("http://localhost/plain"));
  expect(response.status).toBe(200);
});

test("a declared read that swallows its refused write still fails", async () => {
  await using server = serveForTest(probeApp());
  const response = await server.fetch(
    new Request("http://localhost/swallowed"),
  );
  expect(response.status).toBe(500);
  // The refused insert never happened, and the next run starts clean.
  const rows = await client.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM route_effect_probe_canary",
  );
  expect(rows.rows[0]?.count).toBe(0);
  const after = await server.fetch(new Request("http://localhost/plain"));
  expect(after.status).toBe(200);
});
