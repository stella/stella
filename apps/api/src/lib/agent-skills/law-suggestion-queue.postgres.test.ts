import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { aiExecutionRecords } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  callDayOf,
  draft,
  DRAFT_START,
  jobOf,
  proposalsOf,
  seedWaiting,
  startedCalls,
  storeProposal,
  withWaiting,
} from "@/api/tests/helpers/law-draft-runs";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";

import { ringDueLawSuggestions } from "./law-suggestion-queue";

/** Just inside, then just past, the lease a first try takes. */
const LEASED = "2098-02-01T06:04:59Z";
const LEASE_OVER = "2098-02-01T06:05:00Z";

/** Around the end of a UTC day, which is what the calls are counted by. */
const BEFORE_MIDNIGHT = "2098-02-01T23:59:30Z";
const AFTER_MIDNIGHT = "2098-02-02T00:00:30Z";

/** Past the instant the index of one proposal per signal starts at. */
const IN_THE_INDEX = new Date(DRAFT_START);

/** What one watch rings, kept instead of sent. */
const rungBy = async (db: GatedTestDb, at = DRAFT_START) => {
  const signalIds: SafeId<"signal">[] = [];
  const rings = await ringDueLawSuggestions({
    db,
    now: new Date(at),
    ring: async (signalId) => {
      signalIds.push(signalId);
      await Promise.resolve();
    },
  });
  rings.unwrap();
  return signalIds;
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "the queue of law suggestions",
  () => {
    test("a draft clears only its own unwanted job, and the watch every one", async () => {
      await withWaiting(async ({ db, fixture, signalId }) => {
        const other = await seedWaiting(db, 1);
        try {
          const [otherId = panic("Missing signal")] = await other.signalIds();
          for (const { organizationId } of [fixture, other]) {
            // db-await-in-loop: the two organizations of this test
            await takeLawSuggestions(db, organizationId, { since: null });
          }
          expect(await draft(db, { fixture, signalId })).toBe("idle");
          expect(await jobOf(db, signalId)).toBeUndefined();
          expect(await jobOf(db, otherId)).toEqual({
            attempts: 0,
            proposalId: null,
          });
          expect(await rungBy(db)).not.toContain(otherId);
          expect(await jobOf(db, otherId)).toBeUndefined();
        } finally {
          await other.cleanup();
        }
      });
    });

    test("a lost ring comes again, and a doubled one drafts nothing more", async () => {
      await withWaiting(async ({ db, fixture, signalId }) => {
        // The first watch's ring never reaches a worker.
        expect(await rungBy(db)).toContain(signalId);
        expect(await rungBy(db)).toContain(signalId);
        expect(await draft(db, { fixture, signalId })).toBe("drafted");
        expect(await draft(db, { fixture, signalId })).toBe("idle");
        expect(await rungBy(db)).not.toContain(signalId);
        expect(await proposalsOf(db, signalId)).toHaveLength(1);
        expect(await startedCalls(db, fixture)).toBe(1);
      });
    });

    test("two workers on one signal make one call and one proposal", async () => {
      await withWaiting(async ({ db, openClient, fixture, signalId }) => {
        const { db: secondDb } = openClient();
        const outcomes = await Promise.all([
          draft(db, { fixture, signalId }),
          draft(secondDb, { fixture, signalId }),
        ]);
        expect(outcomes.toSorted()).toEqual(["drafted", "idle"]);
        expect(await proposalsOf(db, signalId)).toHaveLength(1);
        expect(await startedCalls(db, fixture)).toBe(1);
      });
    });

    test("a worker lost between the answer and the save leaves a counted call and a retry", async () => {
      await withWaiting(async ({ db, openClient, fixture, signalId }) => {
        const { db: lostDb } = openClient();
        const lost = new TypeError("Connection lost");
        const saves: { mockRestore: () => void }[] = [];
        const crashed = await rejectionOf(
          draft(lostDb, {
            fixture,
            signalId,
            meanwhile: async () => {
              saves.push(spyOn(lostDb, "transaction").mockRejectedValue(lost));
              await Promise.resolve();
            },
          }),
        );
        for (const save of saves) {
          save.mockRestore();
        }
        expect(crashed).toBe(lost);
        expect(await proposalsOf(db, signalId)).toEqual([]);
        expect(await startedCalls(db, fixture)).toBe(1);
        expect(await jobOf(db, signalId)).toEqual({
          attempts: 1,
          proposalId: null,
        });
        expect(await rungBy(db, LEASED)).not.toContain(signalId);
        expect(await draft(db, { fixture, signalId, at: LEASED })).toBe("idle");
        expect(await rungBy(db, LEASE_OVER)).toContain(signalId);
        expect(await draft(db, { fixture, signalId, at: LEASE_OVER })).toBe(
          "drafted",
        );
        expect(await proposalsOf(db, signalId)).toHaveLength(1);
        expect(await startedCalls(db, fixture)).toBe(2);
      });
    });

    test("a late answer saves nothing once another worker has taken the job", async () => {
      await withWaiting(async ({ db, openClient, fixture, signalId }) => {
        const { db: otherDb } = openClient();
        const down = new TypeError("Model unavailable");
        expect(
          await draft(db, {
            fixture,
            signalId,
            meanwhile: async () => {
              // The lease is over, and the second try is still open.
              expect(
                await draft(otherDb, {
                  fixture,
                  signalId,
                  at: LEASE_OVER,
                  meanwhile: async () => await Promise.reject(down),
                }),
              ).toBe("generation_failed");
            },
          }),
        ).toBe("lost");
        expect(await proposalsOf(db, signalId)).toEqual([]);
        expect(await startedCalls(db, fixture)).toBe(2);
        expect(await jobOf(db, signalId)).toEqual({
          attempts: 2,
          proposalId: null,
        });
      });
    });

    test("a request that leaves after midnight counts on the new day", async () => {
      await withWaiting(async ({ db, fixture, signalId }) => {
        expect(
          await draft(db, {
            fixture,
            signalId,
            at: BEFORE_MIDNIGHT,
            meanwhile: async () => {
              expect(await callDayOf(db, fixture)).toEqual({
                day: "2098-02-01",
                startedCalls: 1,
              });
            },
            repairedAt: AFTER_MIDNIGHT,
          }),
        ).toBe("drafted");
        expect(await callDayOf(db, fixture)).toEqual({
          day: "2098-02-02",
          startedCalls: 1,
        });
      });
    });

    test("a request after midnight joins a new day another draft already began", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const { db: otherDb } = openClient();
          const fixture = await seedWaiting(db, 2);
          try {
            const [
              late = panic("Missing signal"),
              early = panic("One signal"),
            ] = await fixture.signalIds();
            const beginNewDay = async () => {
              expect(
                await draft(otherDb, {
                  fixture,
                  signalId: early,
                  at: AFTER_MIDNIGHT,
                }),
              ).toBe("drafted");
            };
            expect(
              await draft(db, {
                fixture,
                signalId: late,
                at: BEFORE_MIDNIGHT,
                meanwhile: beginNewDay,
                repairedAt: AFTER_MIDNIGHT,
              }),
            ).toBe("drafted");
            expect(await callDayOf(db, fixture)).toEqual({
              day: "2098-02-02",
              startedCalls: 2,
            });
          } finally {
            await fixture.cleanup();
          }
        },
      );
    });

    test("the database refuses a second proposal for one signal", async () => {
      await withWaiting(async ({ db, fixture, signalId }) => {
        const proposal = { fixture, signalId, createdAt: IN_THE_INDEX };
        await storeProposal(db, proposal);
        expect(
          getPgErrorCode(await rejectionOf(storeProposal(db, proposal))),
        ).toBe(PG_ERROR.UNIQUE_VIOLATION);
        expect(await proposalsOf(db, signalId)).toHaveLength(1);
      });
    });

    test("a signal that already has a proposal starts no call", async () => {
      await withWaiting(async ({ db, fixture, signalId }) => {
        await storeProposal(db, { fixture, signalId });
        expect(await draft(db, { fixture, signalId })).toBe("already_proposed");
        expect(await startedCalls(db, fixture)).toBe(0);
        expect(await proposalsOf(db, signalId)).toHaveLength(1);
        expect(await jobOf(db, signalId)).toBeUndefined();
      });
    });

    test.each([
      { stored: "since the index starts", createdAt: IN_THE_INDEX },
      {
        stored: "before the index starts",
        createdAt: new Date("2026-12-20T00:00:00Z"),
      },
    ])(
      "a proposal stored while the model answers, dated $stored, ends the draft without a retry",
      async ({ createdAt }) => {
        await withWaiting(async ({ db, openClient, fixture, signalId }) => {
          const { db: otherDb } = openClient();
          expect(
            await draft(db, {
              fixture,
              signalId,
              meanwhile: async () => {
                await storeProposal(otherDb, { fixture, signalId, createdAt });
              },
            }),
          ).toBe("already_proposed");
          expect(await startedCalls(db, fixture)).toBe(1);
          expect(await proposalsOf(db, signalId)).toHaveLength(1);
          expect(await jobOf(db, signalId)).toBeUndefined();
          expect(await rungBy(db, "2098-02-03T06:00:00Z")).not.toContain(
            signalId,
          );
          expect(
            await db
              .select({ id: aiExecutionRecords.id })
              .from(aiExecutionRecords)
              .where(
                eq(aiExecutionRecords.organizationId, fixture.organizationId),
              ),
          ).toEqual([]);
        });
      },
    );

    test("a watch says when organizations past its page still wait", async () => {
      await withWaiting(async ({ db }) => {
        const other = await seedWaiting(db, 1);
        try {
          const watch = async (page?: number) =>
            (
              await ringDueLawSuggestions({
                db,
                now: new Date(DRAFT_START),
                ring: async () => await Promise.resolve(),
                ...(page === undefined ? {} : { page }),
              })
            ).unwrap();
          expect(await watch(1)).toEqual({
            outcome: "rung",
            rung: 1,
            beyondPage: "left_to_next_watch",
          });
          expect(await watch()).toMatchObject({ beyondPage: "none" });
        } finally {
          await other.cleanup();
        }
      });
    });

    test("each watch rings one draft of every organization, however many one has", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const { db: secondDb } = openClient();
          const busy = await seedWaiting(db, 4);
          const quiet = await seedWaiting(db, 1);
          try {
            const busyIds = await busy.signalIds();
            const [quietId = panic("Missing signal")] = await quiet.signalIds();
            const own = (rung: readonly SafeId<"signal">[]) =>
              rung.filter((id) => busyIds.includes(id) || id === quietId);
            const first = own(await rungBy(db));
            expect(first).toHaveLength(2);
            expect(first).toContain(quietId);
            // Untaken, the same draft is rung again, not one more beside it.
            expect(own(await rungBy(db))).toEqual(first);
            const slowId =
              first.find((id) => id !== quietId) ?? panic("Missing ring");
            // While the first organization's model answers, the other is done.
            expect(
              await draft(db, {
                fixture: busy,
                signalId: slowId,
                meanwhile: async () => {
                  expect(
                    await draft(secondDb, {
                      fixture: quiet,
                      signalId: quietId,
                    }),
                  ).toBe("drafted");
                },
              }),
            ).toBe("drafted");
            const next = own(await rungBy(db));
            expect(next).toHaveLength(1);
            expect(next).not.toContain(slowId);
          } finally {
            await quiet.cleanup();
            await busy.cleanup();
          }
        },
      );
    });
  },
);
