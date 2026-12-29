import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { isRecord } from "@/api/lib/type-guards";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";

/**
 * The state guard (`guard_corpus_index_projection_state`) over arbitrary
 * statement sequences on the real schema: no state ever desires an epoch
 * ahead of the canonical row, a desired tuple changes only to the canonical
 * epoch, and a state that trails the canonical epoch with its tuple unchanged
 * still takes bookkeeping updates (the census repair, the queue order).
 */

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** Generations no other gated suite registers. */
const GENERATIONS = ["legislation_v90", "legislation_v91"] as const;
type Generation = (typeof GENERATIONS)[number];

const FINGERPRINTS = ["a".repeat(64), "b".repeat(64)] as const;

type Operation =
  | { type: "bump" }
  | { type: "touch"; generation: Generation }
  | { type: "move"; generation: Generation }
  | {
      type: "write";
      generation: Generation;
      action: "upsert" | "erase";
      fingerprint: 0 | 1;
      /** The epoch written, relative to the canonical epoch. */
      offset: -1 | 0 | 1;
    };

const generation = fc.constantFrom(...GENERATIONS);
const operation: fc.Arbitrary<Operation> = fc.oneof(
  fc.constant({ type: "bump" as const }),
  fc.record({ type: fc.constant("touch" as const), generation }),
  fc.record({ type: fc.constant("move" as const), generation }),
  fc.record({
    type: fc.constant("write" as const),
    generation,
    action: fc.constantFrom("upsert" as const, "erase" as const),
    fingerprint: fc.constantFrom(0 as const, 1 as const),
    offset: fc.constantFrom(-1 as const, 0 as const, 1 as const),
  }),
);

type DesiredTuple = {
  action: string;
  epoch: bigint;
  fingerprint: string | null;
  indexId: string | null;
};

const sameContent = (left: DesiredTuple, right: DesiredTuple) =>
  left.action === right.action &&
  left.fingerprint === right.fingerprint &&
  left.indexId === right.indexId;

const readSnapshot = async (db: GatedTestDb, entityId: string) => {
  const canonicalRow = executedRows(
    await db.execute(sql`
      SELECT projection_epoch::text AS epoch FROM legislation_documents
      WHERE id = ${entityId}
    `),
  ).at(0);
  const canonical =
    isRecord(canonicalRow) && typeof canonicalRow["epoch"] === "string"
      ? BigInt(canonicalRow["epoch"])
      : panic("The fixture document is gone");
  const states = new Map<string, DesiredTuple>();
  for (const row of executedRows(
    await db.execute(sql`
      SELECT generation, desired_action AS action,
        desired_epoch::text AS epoch, desired_fingerprint AS fingerprint,
        desired_index_id AS "indexId"
      FROM corpus_index_projection_states
      WHERE family = 'legislation' AND entity_id = ${entityId}
    `),
  )) {
    if (
      !isRecord(row) ||
      typeof row["generation"] !== "string" ||
      typeof row["action"] !== "string" ||
      typeof row["epoch"] !== "string"
    ) {
      return panic("Unexpected projection state row");
    }
    const fingerprint = row["fingerprint"];
    const indexId = row["indexId"];
    states.set(row["generation"], {
      action: row["action"],
      epoch: BigInt(row["epoch"]),
      fingerprint: typeof fingerprint === "string" ? fingerprint : null,
      indexId: typeof indexId === "string" ? indexId : null,
    });
  }
  return { canonical, states };
};

const statementFor = (
  entityId: string,
  input: Operation,
  canonical: bigint,
) => {
  switch (input.type) {
    case "bump":
      return sql`
        UPDATE legislation_documents
        SET projection_epoch = projection_epoch + 1
        WHERE id = ${entityId}
      `;
    case "touch":
      return sql`
        UPDATE corpus_index_projection_states
        SET updated_at = clock_timestamp()
        WHERE family = 'legislation' AND generation = ${input.generation}
          AND entity_id = ${entityId}
      `;
    case "move":
      return sql`
        UPDATE corpus_index_projection_states
        SET desired_epoch = ${canonical.toString()}::bigint,
            desired_at = clock_timestamp()
        WHERE family = 'legislation' AND generation = ${input.generation}
          AND entity_id = ${entityId}
      `;
    case "write": {
      const upsert = input.action === "upsert";
      const epoch = canonical + BigInt(input.offset);
      return sql`
        UPDATE corpus_index_projection_states
        SET desired_action = ${input.action},
            desired_epoch = ${epoch.toString()}::bigint,
            desired_fingerprint = ${upsert ? FINGERPRINTS[input.fingerprint] : null},
            desired_index_id = ${upsert ? `${input.generation}_cze` : null},
            desired_at = clock_timestamp()
        WHERE family = 'legislation' AND generation = ${input.generation}
          AND entity_id = ${entityId}
      `;
    }
    default:
      input satisfies never;
      return panic(`Unhandled operation: ${String(input)}`);
  }
};

const registerGenerations = async (db: GatedTestDb) => {
  for (const name of GENERATIONS) {
    // db-await-in-loop: two fixture generations, registered once per suite
    await db.execute(sql`
      INSERT INTO corpus_index_generations (
        family, generation, cluster, manifest_digest, status
      ) VALUES (
        'legislation', ${name}, 'q09',
        ${corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.legislation_v3)},
        'building'
      )
    `);
  }
};

const removeGenerations = async (db: GatedTestDb) => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1937007986, 1)`);
    await tx.execute(sql`
      UPDATE corpus_index_generations SET status = 'retiring'
      WHERE family = 'legislation' AND generation IN (${sql.join(
        GENERATIONS.map((name) => sql`${name}`),
        sql`, `,
      )})
    `);
    await tx.execute(sql`
      DELETE FROM corpus_index_projection_states
      WHERE family = 'legislation' AND generation IN (${sql.join(
        GENERATIONS.map((name) => sql`${name}`),
        sql`, `,
      )})
    `);
  });
  await db.execute(sql`
    UPDATE corpus_index_generations SET status = 'retired'
    WHERE family = 'legislation' AND generation IN (${sql.join(
      GENERATIONS.map((name) => sql`${name}`),
      sql`, `,
    )})
  `);
  await db.execute(sql`
    DELETE FROM corpus_index_generations
    WHERE family = 'legislation' AND generation IN (${sql.join(
      GENERATIONS.map((name) => sql`${name}`),
      sql`, `,
    )})
  `);
};

/** One document at canonical epoch 1, desired in both generations at 1. */
const seedDocument = async (db: GatedTestDb, sourceId: string) => {
  const entityId = Bun.randomUUIDv7();
  const suffix = entityId.replaceAll("-", "").slice(-12);
  await db.execute(sql`
    INSERT INTO legislation_documents (
      id, source_id, eli, title, country, language, document_type, status,
      content_hash, projection_epoch
    ) VALUES (
      ${entityId}, ${sourceId}, ${`eli/cz/trailing/${suffix}`}, 'Act', 'CZE',
      'cs', 'act', 'current', ${"f".repeat(64)}, 1
    )
  `);
  for (const name of GENERATIONS) {
    // db-await-in-loop: one state per fixture generation
    await db.execute(sql`
      INSERT INTO corpus_index_projection_states (
        family, generation, entity_id, desired_action, desired_epoch,
        desired_fingerprint, desired_index_id, desired_at
      ) VALUES (
        'legislation', ${name}, ${entityId}, 'upsert', 1, ${FINGERPRINTS[0]},
        ${`${name}_cze`}, statement_timestamp()
      )
    `);
  }
  return entityId;
};

const attempt = async (
  db: GatedTestDb,
  statement: ReturnType<typeof sql>,
): Promise<{ accepted: boolean; message: string }> => {
  try {
    await db.execute(statement);
    return { accepted: true, message: "" };
  } catch (error) {
    // The message is the guard's RAISE text, which the property checks.
    const messages: string[] = [];
    for (
      let current: unknown = error, depth = 0;
      current instanceof Error && depth < 6;
      current = current.cause, depth += 1
    ) {
      messages.push(current.message);
    }
    return { accepted: false, message: messages.join(" | ") };
  }
};

/**
 * The state guard's rule, restated for the statements this suite runs (every
 * state unapplied and eligible): no decrease; a content change takes a newer
 * epoch; a written tuple carries the canonical epoch, and only a row whose
 * whole desired tuple is unchanged may stay below it.
 */
const guardAdmits = (
  input: Operation,
  { canonical, states }: Awaited<ReturnType<typeof readSnapshot>>,
): boolean => {
  if (input.type === "bump" || input.type === "touch") {
    return true;
  }
  const old =
    states.get(input.generation) ?? panic(`Missing ${input.generation} state`);
  const upsert = input.type === "write" && input.action === "upsert";
  const next: DesiredTuple =
    input.type === "move"
      ? { ...old, epoch: canonical }
      : {
          action: input.action,
          epoch: canonical + BigInt(input.offset),
          fingerprint: upsert ? FINGERPRINTS[input.fingerprint] : null,
          indexId: upsert ? `${input.generation}_cze` : null,
        };
  if (next.epoch < old.epoch) {
    return false;
  }
  const contentChanged = !sameContent(old, next);
  if (contentChanged && next.epoch <= old.epoch) {
    return false;
  }
  const unchanged = !contentChanged && next.epoch === old.epoch;
  return next.epoch === canonical || (next.epoch < canonical && unchanged);
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("the projection state guard (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("the projection state guard (postgres)", () => {
    // timeout: 40 generated runs of up to 24 statements, each read back twice.
    test("no state leads the canonical epoch, a changed tuple takes the canonical epoch, and a trailing state still takes bookkeeping", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const sourceId = Bun.randomUUIDv7();
        const documents: string[] = [];
        await db.execute(sql`
          INSERT INTO legislation_sources (id, adapter_key, name)
          VALUES (${sourceId}, ${`projection-trailing-${sourceId}`}, 'Projection trailing state')
        `);
        await registerGenerations(db);
        try {
          await assertProperty(
            "no state leads the canonical epoch, a changed tuple takes the canonical epoch, and a trailing state still takes bookkeeping",
            fc.asyncProperty(
              fc.array(operation, { minLength: 1, maxLength: 24 }),
              async (operations) => {
                const entityId = await seedDocument(db, sourceId);
                documents.push(entityId);
                for (const input of operations) {
                  // db-await-in-loop: each generated statement runs alone and is judged on the rows it left
                  const before = await readSnapshot(db, entityId);
                  const outcome = await attempt(
                    db,
                    statementFor(entityId, input, before.canonical),
                  );
                  // The guard admits exactly what the rule says, and a
                  // refusal is the guard's own.
                  expect(outcome.accepted).toBe(guardAdmits(input, before));
                  if (!outcome.accepted) {
                    expect(outcome.message).toMatch(/corpus index desired/u);
                  }
                  const after = await readSnapshot(db, entityId);
                  for (const [name, state] of after.states) {
                    expect(state.epoch <= after.canonical).toBe(true);
                    const previous =
                      before.states.get(name) ??
                      panic(`Missing ${name} state before the statement`);
                    // A state's epoch moves only onto the canonical one, so
                    // no generation numbers epochs of its own.
                    if (state.epoch !== previous.epoch) {
                      expect(state.epoch).toBe(after.canonical);
                    }
                    if (!sameContent(previous, state)) {
                      expect(state.epoch).toBe(after.canonical);
                      expect(state.epoch > previous.epoch).toBe(true);
                    }
                  }
                }
              },
            ),
            { numRuns: 40 },
          );
          // Sampled hit: a trailing state takes a bookkeeping update, and a
          // content change at its own stale epoch is refused.
          const entityId = await seedDocument(db, sourceId);
          documents.push(entityId);
          const [first] = GENERATIONS;
          const outcomeOf = async (input: Operation, canonical: bigint) =>
            await attempt(db, statementFor(entityId, input, canonical));
          expect((await outcomeOf({ type: "bump" }, 1n)).accepted).toBe(true);
          expect(
            (await outcomeOf({ type: "touch", generation: first }, 2n))
              .accepted,
          ).toBe(true);
          const stale = await outcomeOf(
            {
              type: "write",
              generation: first,
              action: "erase",
              fingerprint: 0,
              offset: -1,
            },
            2n,
          );
          expect(stale).toEqual({
            accepted: false,
            message: expect.stringContaining(
              "changed corpus index desired state requires a newer epoch",
            ),
          });
          expect(
            (
              await outcomeOf(
                {
                  type: "write",
                  generation: first,
                  action: "erase",
                  fingerprint: 0,
                  offset: 0,
                },
                2n,
              )
            ).accepted,
          ).toBe(true);
        } finally {
          await removeGenerations(db);
          if (documents.length > 0) {
            await db.execute(sql`
              DELETE FROM legislation_documents
              WHERE id IN (${sql.join(
                documents.map((id) => sql`${id}`),
                sql`, `,
              )})
            `);
          }
          await db.execute(sql`
            DELETE FROM legislation_sources WHERE id = ${sourceId}
          `);
        }
      });
    }, 300_000);
  });
}
