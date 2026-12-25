import { Result } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { createDatabasePasswordSource } from "@/api/db/database-password";
import { attemptDatabaseLogin } from "@/api/db/sql-client";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const randomHex = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toHex();

if (!databaseUrl || !runPostgresTests) {
  describe.skip("database password against Postgres", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  test("new connections work through a password change", async () => {
    // Hex only, so both are safe to splice into DDL.
    const role = `stella_password_${randomHex().slice(0, 16)}`;
    const first = randomHex();
    const second = randomHex();
    const url = new URL(databaseUrl);
    url.username = role;
    url.password = first;
    let reads = 0;
    let time = 0;

    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const owner = openClient().sql;
      await owner.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${first}'`);
      const fixed = openClient({ databaseUrl: url.toString(), max: 4 }).sql;
      const live = openClient({
        databaseUrl: url.toString(),
        max: 4,
        password: createDatabasePasswordSource({
          initial: first,
          // The store follows the database a few reads later.
          readSecret: async (stage) => {
            reads += 1;
            const stored = reads < 6 ? first : second;
            return await Promise.resolve(
              Result.ok(stage === "AWSCURRENT" ? stored : undefined),
            );
          },
          logIn: async (password) =>
            await attemptDatabaseLogin({
              url: url.toString(),
              password,
              timeoutMs: HAPPY_PATH_TIMEOUT_MS,
            }),
          now: () => time,
          sleep: async (milliseconds) => {
            time += milliseconds;
            await Promise.resolve();
          },
        }),
      }).sql;
      try {
        await owner.unsafe(`ALTER ROLE "${role}" PASSWORD '${second}'`);

        const outcomes = async (client: SQL) =>
          await Promise.all(
            Array.from(
              { length: 8 },
              async () =>
                await Result.tryPromise({
                  try: async () => {
                    await client`SELECT 1`;
                  },
                  catch: (cause) => cause,
                }),
            ),
          );

        const withoutSource = await outcomes(fixed);
        expect(withoutSource.every((outcome) => outcome.isErr())).toBe(true);
        const withSource = await outcomes(live);
        expect(withSource.every((outcome) => outcome.isOk())).toBe(true);
      } finally {
        await owner.unsafe(`DROP ROLE IF EXISTS "${role}"`);
      }
    });
  });
}
