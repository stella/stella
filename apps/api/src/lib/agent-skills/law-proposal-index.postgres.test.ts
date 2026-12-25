import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { SKILL_LAW_PROPOSAL_UNIQUE_INDEXES } from "@/api/db/online-unique-indexes";
import { agentSkillProposals } from "@/api/db/schema";
import {
  draft,
  proposalsOf,
  restoreJob,
  startedCalls,
  storeProposal,
  withWaiting,
} from "@/api/tests/helpers/law-draft-runs";

const BEFORE_THE_RULE = new Date("2026-12-20T00:00:00Z");
const [LAW_SIGNAL_INDEX] = SKILL_LAW_PROPOSAL_UNIQUE_INDEXES;

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "the index of one proposal per law signal",
  () => {
    // timeout: ten generated histories, each with an index build and a draft
    test("proposals from before the rule stay as they are, and none is added", async () => {
      await withWaiting(async ({ db, openClient, fixture, signalId }) => {
        const { sql: client } = openClient({ max: 1 });
        await assertProperty(
          "law proposals stored before the unique index keep their rows",
          fc.asyncProperty(
            fc.array(fc.integer({ min: 0, max: 86_400_000 }), {
              minLength: 2,
              maxLength: 5,
            }),
            fc.constantFrom("UTC", "Europe/Prague", "America/New_York"),
            async (offsets, zone) => {
              await db
                .delete(agentSkillProposals)
                .where(eq(agentSkillProposals.lawSignalId, signalId));
              await client.unsafe(
                `DROP INDEX CONCURRENTLY IF EXISTS ${LAW_SIGNAL_INDEX.name}`,
              );
              for (const offset of offsets) {
                // db-await-in-loop: at most five fixture rows
                await storeProposal(db, {
                  fixture,
                  signalId,
                  createdAt: new Date(BEFORE_THE_RULE.getTime() + offset),
                });
              }
              const stored = await proposalsOf(db, signalId);
              await client.unsafe(`SET TIME ZONE '${zone}'`);
              await client.unsafe(LAW_SIGNAL_INDEX.createSql);
              const [built] = await client<
                { valid: boolean; definition: string }[]
              >`SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition
                FROM pg_index WHERE indexrelid = ${LAW_SIGNAL_INDEX.name}::regclass`;
              expect(built).toEqual({
                valid: true,
                definition: `CREATE UNIQUE INDEX ${LAW_SIGNAL_INDEX.name} ${LAW_SIGNAL_INDEX.definitionBody}`,
              });
              expect(stored).toHaveLength(offsets.length);
              // A finished draft removes its job; each history gets it back.
              await restoreJob(db, { fixture, signalId });
              expect(await draft(db, { fixture, signalId })).toBe(
                "already_proposed",
              );
              expect(await proposalsOf(db, signalId)).toEqual(stored);
              expect(await startedCalls(db, fixture)).toBe(0);
            },
          ),
          { numRuns: 10 },
        );
      });
    }, 120_000);
  },
);
