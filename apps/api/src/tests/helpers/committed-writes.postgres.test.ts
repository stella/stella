import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { watchCommittedWrites } from "./committed-writes";
import type { WatchedDatabase } from "./committed-writes";
import { postgresDatabase } from "./observed-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const PROBE = "public.committed_writes_probe";

type Probe = {
  /** One statement in its own transaction, as the watched work runs it. */
  commit: (statement: string) => Promise<void>;
  observe: WatchedDatabase;
  /** Statements of one transaction that ends in a rollback. */
  rollBack: (statement: string) => Promise<void>;
};

const withProbe = async (
  url: string,
  run: (probe: Probe) => Promise<void>,
  security = "",
) =>
  await withGatedTestClients(url, async ({ openClient }) => {
    const { sql } = openClient({ max: 1 });
    const commit = async (statement: string) => {
      await sql.unsafe(statement);
    };
    await commit(`
      CREATE TABLE ${PROBE} (id int PRIMARY KEY, value int NOT NULL);
      INSERT INTO ${PROBE} VALUES (1, 0), (2, 0), (3, 0);
      ${security}
    `);
    try {
      await run({
        commit,
        observe: postgresDatabase(openClient({ max: 3 }).sql),
        rollBack: async (statement) =>
          await commit(`BEGIN; ${statement}; ROLLBACK`),
      });
    } finally {
      await commit(`DROP TABLE ${PROBE}`);
    }
  });

type Watch = Awaited<ReturnType<typeof watchCommittedWrites>>;

const withWatch = async (
  observe: WatchedDatabase,
  run: (watch: Watch) => Promise<void>,
) => {
  const watch = await watchCommittedWrites(observe);
  try {
    await run(watch);
  } finally {
    await watch.release();
  }
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("committed writes (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("committed writes (postgres)", () => {
    test.each([
      {
        found: { replaced: 0, rows: [{ id: 4, value: 1 }], written: 1 },
        name: "an added row",
        statement: `INSERT INTO ${PROBE} VALUES (4, 1)`,
      },
      {
        found: { replaced: 1, rows: [{ id: 2, value: 1 }], written: 1 },
        name: "a changed row",
        statement: `UPDATE ${PROBE} SET value = 1 WHERE id = 2`,
      },
      {
        found: { replaced: 1, rows: [], written: 0 },
        name: "a removed row",
        statement: `DELETE FROM ${PROBE} WHERE id = 2`,
      },
    ])("finds $name", async ({ found, statement }) => {
      await withProbe(databaseUrl, async ({ commit, observe }) => {
        await withWatch(observe, async (watch) => {
          await commit(statement);
          expect(await watch.writes()).toEqual([{ table: PROBE, ...found }]);
        });
      });
    });

    test("finds nothing where nothing was committed", async () => {
      await withProbe(databaseUrl, async ({ commit, observe, rollBack }) => {
        await withWatch(observe, async (watch) => {
          expect(await watch.writes()).toEqual([]);
          await rollBack(`UPDATE ${PROBE} SET value = 9`);
          await rollBack(`DELETE FROM ${PROBE}`);
          await commit(`SELECT id FROM ${PROBE} FOR UPDATE`);
          expect(await watch.writes()).toEqual([]);
        });
      });
    });

    test("finds what the table's own policies hide from its owner", async () => {
      await withProbe(
        databaseUrl,
        async ({ commit, observe }) => {
          await withWatch(observe, async (watch) => {
            await commit(`INSERT INTO ${PROBE} VALUES (4, 1)`);
            expect(await watch.writes()).toEqual([
              {
                replaced: 0,
                rows: [{ id: 4, value: 1 }],
                table: PROBE,
                written: 1,
              },
            ]);
            expect(
              await observe.read(`
              SELECT relforcerowsecurity AS forced FROM pg_class
              WHERE oid = '${PROBE}'::regclass`),
            ).toMatchObject([{ forced: true }]);
          });
        },
        `ALTER TABLE ${PROBE} ENABLE ROW LEVEL SECURITY;
         ALTER TABLE ${PROBE} FORCE ROW LEVEL SECURITY;
         CREATE POLICY probe_insert ON ${PROBE} FOR INSERT WITH CHECK (true);`,
      );
    });

    test("leaves out what someone else commits beside the watched work", async () => {
      await withProbe(databaseUrl, async ({ commit, observe }) => {
        await withWatch(observe, async (watch) => {
          await watch.aside(async () => {
            await commit(`INSERT INTO ${PROBE} VALUES (4, 1)`);
            await commit(`UPDATE ${PROBE} SET value = 1 WHERE id = 1`);
            await commit(`DELETE FROM ${PROBE} WHERE id = 2`);
          });
          expect(await watch.writes()).toEqual([]);
          await commit(`UPDATE ${PROBE} SET value = 2 WHERE id IN (3, 4)`);
          expect(await watch.writes()).toMatchObject([
            { replaced: 0, table: PROBE, written: 2 },
          ]);
        });
      });
    });

    test("names every row version left by any series of statements", async () => {
      const id = fc.integer({ max: 6, min: 1 });
      await withProbe(databaseUrl, async ({ commit, observe, rollBack }) => {
        await assertProperty(
          "committed row versions match a model of the statements",
          fc.asyncProperty(
            fc.array(
              fc.record({
                ending: fc.constantFrom("commit", "rollback"),
                id,
                kind: fc.constantFrom("delete", "insert", "update"),
              }),
              { maxLength: 8 },
            ),
            async (statements) => {
              await commit(`
                DELETE FROM ${PROBE};
                INSERT INTO ${PROBE} VALUES (1, 0), (2, 0), (3, 0)`);
              const untouched = new Set([1, 2, 3]);
              const left = new Set<number>();
              await withWatch(observe, async (watch) => {
                for (const statement of statements) {
                  const text = {
                    delete: `DELETE FROM ${PROBE} WHERE id = ${statement.id}`,
                    insert: `INSERT INTO ${PROBE} VALUES (${statement.id}, 1)
                    ON CONFLICT DO NOTHING`,
                    update: `UPDATE ${PROBE} SET value = value + 1
                    WHERE id = ${statement.id}`,
                  }[statement.kind];
                  if (statement.ending === "rollback") {
                    await rollBack(text);
                    continue;
                  }
                  await commit(text);
                  const stored =
                    untouched.has(statement.id) || left.has(statement.id);
                  switch (statement.kind) {
                    case "delete":
                      untouched.delete(statement.id);
                      left.delete(statement.id);
                      break;
                    case "insert":
                      if (!stored) {
                        left.add(statement.id);
                      }
                      break;
                    case "update":
                      if (stored) {
                        untouched.delete(statement.id);
                        left.add(statement.id);
                      }
                      break;
                    default:
                      statement.kind satisfies never;
                      panic("Unknown statement");
                  }
                }
                const expected = {
                  replaced: 3 - untouched.size,
                  table: PROBE,
                  written: left.size,
                };
                expect(await watch.writes()).toMatchObject(
                  expected.replaced === 0 && expected.written === 0
                    ? []
                    : [expected],
                );
              });
            },
          ),
        );
      });
    });
  });
}
