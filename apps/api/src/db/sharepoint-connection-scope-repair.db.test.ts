import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId } from "@/api/lib/branded-types";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { createUngatedTableGateForTests } from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import {
  bindBytesAsHex,
  createSharepointConnectionScopeRepair,
} from "./sharepoint-connection-scope-repair";

type PgliteClient = Awaited<ReturnType<typeof createTestPglite>>;

const connectionOver = (client: PgliteClient): OnlineMigrationConnection => ({
  execute: async (query, params = []) => {
    await client.query(query, [...params]);
  },
  query: async (query, params = []) =>
    (await client.query(query, [...params])).rows,
  release: () => {},
});

const CONSTRAINT = "sharepoint_connections_state_fields_check";

type ConnectionRow = {
  id: string;
  status: string;
  scope: string | null;
  access_token_encrypted: string;
  refresh_token_encrypted: string | null;
  account_label: string | null;
};

const readConnections = async (
  client: PgliteClient,
): Promise<ConnectionRow[]> =>
  (
    await client.query<ConnectionRow>(
      `SELECT id::text AS id, status, scope,
              encode(access_token_encrypted, 'hex') AS access_token_encrypted,
              encode(refresh_token_encrypted, 'hex') AS refresh_token_encrypted,
              account_label
         FROM sharepoint_connections ORDER BY id`,
    )
  ).rows;

const checkValidated = async (client: PgliteClient) =>
  (
    await client.query<{ validated: boolean }>(
      `SELECT convalidated AS validated FROM pg_constraint
        WHERE conrelid = 'public.sharepoint_connections'::regclass
          AND conname = '${CONSTRAINT}'`,
    )
  ).rows.at(0)?.validated;

let users = 0;

const insertConnection = async (
  client: PgliteClient,
  { status, scope }: { status: string; scope: string | null },
) => {
  users += 1;
  const userId = `sharepoint-repair-user-${users}`;
  await client.query(
    `INSERT INTO "user" (id, name, email) VALUES ($1, 'Member', $2)`,
    [userId, `${userId}@example.invalid`],
  );
  const id = createSafeId<"sharepointConnection">();
  await client.query(
    `INSERT INTO sharepoint_connections
       (id, organization_id, user_id, access_token_encrypted, access_token_iv,
        refresh_token_encrypted, refresh_token_iv, scope, account_label, status)
     VALUES ($1, 'org-sharepoint-repair', $2, '\\x0a0b', '\\x0c', '\\x0d0e', '\\x0f',
             $3, 'member@example.invalid', $4)`,
    [id, userId, scope, status],
  );
  return id;
};

/** More movable rows than two batches, so the repair resumes across them. */
const BULK = 1103;

// timeout: builds a database from the schema and moves over a thousand rows in batches.
test("moves every connected row without a scope to reconnect-required, touching nothing else, then validates and converges", async () => {
  const client = await createTestPglite();
  const connection = connectionOver(client);
  const events: unknown[] = [];
  const repair = createSharepointConnectionScopeRepair({
    sleep: async () => {},
    readVerdict: async () => ({
      kind: "normal",
      signals: [
        {
          indicator: "ebs_balance",
          kind: "normal",
          value: 90,
          threshold: 70,
          observedAt: "2026-12-09T12:00:00.000Z",
          reason: "Injected health for repair semantics",
        },
      ],
    }),
    log: (record) => {
      events.push(record);
    },
  });
  await client.query(
    `INSERT INTO organization (id, name, slug, created_at)
     VALUES ('org-sharepoint-repair', 'Firm', 'firm-sharepoint-repair', now())`,
  );
  // The database as the deploy finds it: connections stored before the rule,
  // then the rule added NOT VALID.
  const definition =
    (
      await client.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
          WHERE conrelid = 'public.sharepoint_connections'::regclass
            AND conname = '${CONSTRAINT}'`,
      )
    ).rows.at(0)?.definition ?? "";
  expect(definition).toContain("CHECK");
  await client.query(
    `ALTER TABLE sharepoint_connections DROP CONSTRAINT "${CONSTRAINT}"`,
  );
  const movable: string[] = [
    await insertConnection(client, { status: "connected", scope: null }),
    await insertConnection(client, { status: "connected", scope: null }),
  ];
  await insertConnection(client, {
    status: "connected",
    scope: "Sites.Read.All offline_access",
  });
  await insertConnection(client, {
    status: "reconnect_required",
    scope: null,
  });
  await insertConnection(client, {
    status: "reconnect_required",
    scope: "Sites.Read.All",
  });
  await client.query(
    `INSERT INTO "user" (id, name, email)
     SELECT 'sharepoint-bulk-' || n, 'Member', 'sharepoint-bulk-' || n || '@example.invalid'
       FROM generate_series(1, $1::int) AS n`,
    [BULK],
  );
  const bulk = await client.query<{ id: string }>(
    `INSERT INTO sharepoint_connections
       (id, organization_id, user_id, access_token_encrypted, access_token_iv, status)
     SELECT gen_random_uuid(), 'org-sharepoint-repair', 'sharepoint-bulk-' || n,
            '\\x0a', '\\x0b', 'connected'
       FROM generate_series(1, $1::int) AS n
     RETURNING id::text AS id`,
    [BULK],
  );
  movable.push(...bulk.rows.map(({ id }) => id));
  await client.query(
    `ALTER TABLE sharepoint_connections ADD CONSTRAINT "${CONSTRAINT}" ${definition} NOT VALID`,
  );
  expect(await checkValidated(client)).toBe(false);
  const before = await readConnections(client);

  expect((await repair.readCompletion(connection)).type).not.toBe("complete");
  expect(
    await repair.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });
  expect((await repair.readCompletion(connection)).type).toBe("complete");
  expect(await checkValidated(client)).toBe(true);

  // Exactly the movable rows changed, and only their status.
  const after = await readConnections(client);
  const movableIds = new Set(movable);
  expect(after).toEqual(
    before.map((row) =>
      movableIds.has(row.id) ? { ...row, status: "reconnect_required" } : row,
    ),
  );
  // One event per moved connection, naming it by id.
  expect(
    events
      .filter(
        (event): event is { connectionId: string } =>
          typeof event === "object" &&
          event !== null &&
          "event" in event &&
          event.event === "sharepoint_connection_reconnect_required" &&
          "connectionId" in event,
      )
      .map(({ connectionId }) => connectionId)
      .toSorted(),
  ).toEqual([...movable].toSorted());

  // A second run moves nothing.
  events.length = 0;
  expect(
    await repair.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });
  expect(await readConnections(client)).toEqual(after);
  expect(
    events.filter(
      (event) =>
        typeof event === "object" && event !== null && "connectionId" in event,
    ),
  ).toEqual([]);

  // The validated rule refuses a new connected row without a scope.
  const [scopeless] = await Promise.allSettled([
    insertConnection(client, { status: "connected", scope: null }),
  ]);
  expect(scopeless.status).toBe("rejected");
}, 120_000);

test("byte parameters bind as hex decoded in SQL, and only where rendered once", async () => {
  expect(
    bindBytesAsHex(
      "UPDATE t SET a = $1 WHERE b IS NOT DISTINCT FROM $2 AND c = $12",
      [
        "x",
        new Uint8Array([0, 171, 255]),
        ...Array.from({ length: 9 }, () => 1),
        2,
      ],
    ),
  ).toEqual({
    text: "UPDATE t SET a = $1 WHERE b IS NOT DISTINCT FROM decode($2, 'hex') AND c = $12",
    params: ["x", "00abff", ...Array.from({ length: 9 }, () => 1), 2],
  });
  expect(
    await rejectionOf(
      Promise.resolve().then(() =>
        bindBytesAsHex("SELECT $1, $1", [new Uint8Array([1])]),
      ),
    ),
  ).toMatchObject({
    message: expect.stringContaining("rendered exactly once"),
  });
});
