import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";

import {
  agentSkillLawJobs,
  agentSkillLawMemberSettings,
  agentSkillProposals,
  agentSkills,
  aiExecutionRecords,
  auditLogs,
} from "@/api/db/schema";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  draft,
  jobOf,
  proposalsOf,
  seedWaiting,
  startedCalls,
} from "@/api/tests/helpers/law-draft-runs";
import {
  type LawComputerAnswer,
  type LawMembers,
  lawMembersOf,
} from "@/api/tests/helpers/law-member-computers";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";

import { LAW_DRAFT_MS } from "./law-proposal-draft";
import { DRAFT_LEASE_MS } from "./law-proposals";
import { ringDueLawSuggestions } from "./law-suggestion-queue";
import { MAX_LAW_SUGGESTION_CALLS_PER_DAY } from "./law-suggestions";

const START = new Date("2098-02-01T06:00:00Z");
const HOUR_MS = 3_600_000;
const hours = (count: number) => new Date(START.getTime() + count * HOUR_MS);

type World = {
  db: GatedTestDb;
  fixture: Awaited<ReturnType<typeof seedWaiting>>;
  members: LawMembers;
  signalIds: SafeId<"signal">[];
  run: (options?: {
    at?: Date;
    answer?: LawComputerAnswer;
    signalId?: SafeId<"signal">;
  }) => Promise<string>;
};

/** Suggestions on, the skill's author agreed, and `changes` drafts waiting. */
const withAgreedAuthor = async (
  { key, changes = 1 }: { key: boolean; changes?: number },
  run: (world: World) => Promise<void>,
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedWaiting(db, changes, async (seeded) => {
        await takeLawSuggestions(db, seeded.organizationId, { key });
        await lawMembersOf(db, seeded.organizationId).agree(
          seeded.userId,
          START,
        );
      });
      const members = lawMembersOf(db, fixture.organizationId);
      try {
        const signalIds = await fixture.signalIds();
        await run({
          db,
          fixture,
          members,
          signalIds,
          run: async ({
            at = START,
            answer,
            signalId = signalIds[0] ?? panic("Missing signal"),
          } = {}) =>
            await draft(db, {
              fixture,
              signalId,
              at: at.toISOString(),
              computers: members.computers(answer),
            }),
        });
      } finally {
        await fixture.cleanup();
        await members.cleanup();
      }
    },
  );

/** Where the organization's proposals were written, in order. */
const writtenOn = async (
  db: GatedTestDb,
  organizationId: SafeId<"organization">,
) =>
  await db
    .select({
      target: aiExecutionRecords.target,
      fallbackReason: aiExecutionRecords.fallbackReason,
    })
    .from(aiExecutionRecords)
    .innerJoin(
      agentSkillProposals,
      eq(agentSkillProposals.id, aiExecutionRecords.agentSkillProposalId),
    )
    .where(eq(aiExecutionRecords.organizationId, organizationId))
    .orderBy(asc(aiExecutionRecords.createdAt));

const waitingUntil = async (db: GatedTestDb, signalId: SafeId<"signal">) =>
  (
    await db
      .select({
        waitsUntil: agentSkillLawJobs.waitsUntil,
        runAt: agentSkillLawJobs.runAt,
      })
      .from(agentSkillLawJobs)
      .where(eq(agentSkillLawJobs.signalId, signalId))
  ).at(0);

/** Whether the watch rings the draft at `at`. */
const isRung = async (
  db: GatedTestDb,
  signalId: SafeId<"signal">,
  at: Date,
) => {
  const rung: string[] = [];
  const result = await ringDueLawSuggestions({
    db,
    now: at,
    ring: async (id) => {
      rung.push(id);
      await Promise.resolve();
    },
  });
  result.unwrap();
  return rung.includes(signalId);
};

test("a first lease outlasts a computer's run and the cloud call after it", () => {
  expect(DRAFT_LEASE_MS).toBeGreaterThan(LAW_DRAFT_MS);
});

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "law suggestions on a member's own computer",
  () => {
    test("the agreed member's computer writes it, with or without a key, and is free again", async () => {
      for (const key of [true, false]) {
        // db-await-in-loop: one organization per case
        await withAgreedAuthor({ key }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          await members.connect(fixture.userId, START);
          let during: unknown;
          expect(
            await run({
              answer: {
                meanwhile: async (userId) => {
                  during = await members.read(userId, START);
                },
              },
            }),
          ).toBe("drafted");
          expect(during).toMatchObject({
            answer: "agreed",
            running: "running",
          });
          expect(await members.read(fixture.userId, START)).toMatchObject({
            running: "idle",
          });
          expect(
            await proposalsOf(db, signalIds[0] ?? panic("Missing signal")),
          ).toHaveLength(1);
          expect(await writtenOn(db, fixture.organizationId)).toEqual([
            { target: "desktop", fallbackReason: null },
          ]);
          expect(await startedCalls(db, fixture)).toBe(1);
        });
      }
    });

    test("the author goes first, then whoever wrote one longest ago; nobody else is asked", async () => {
      await withAgreedAuthor({ key: true, changes: 4 }, async (world) => {
        const { fixture, members, run, signalIds } = world;
        const declined = await members.add();
        const unasked = await members.add();
        const reader = await members.add("member");
        const [first, second] = [await members.add(), await members.add()];
        for (const userId of [declined, unasked, reader, first, second]) {
          // db-await-in-loop: a handful of fixture members
          await members.connect(userId, START);
        }
        await members.decline(declined, START);
        // May read the skill, not edit it.
        await members.agree(reader, START);
        await members.agree(first, START);
        await members.agree(second, START);
        await members.connect(fixture.userId, START);
        expect(
          await run({ signalId: signalIds[0] ?? panic("Missing signal") }),
        ).toBe("drafted");
        expect(members.asked).toEqual([fixture.userId]);
        await members.disconnect(fixture.userId);
        for (const [index, signalId] of signalIds.slice(1).entries()) {
          // db-await-in-loop: each run changes whose turn is next
          expect(await run({ signalId, at: hours(index + 1) })).toBe("drafted");
        }
        const turns = members.asked.slice(1);
        expect(turns.slice(0, 2).toSorted()).toEqual(
          [first, second].toSorted(),
        );
        expect(turns[2]).toBe(turns[0]);
      });
    });

    test("a private skill goes to its author's computer only, and never to another organization's member", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run } = world;
        await db
          .update(agentSkills)
          .set({ scope: "private" })
          .where(eq(agentSkills.id, fixture.skillId));
        const colleague = await members.add();
        await members.agree(colleague, START);
        await members.connect(colleague, START);
        await withAgreedAuthor({ key: false }, async (other) => {
          await other.members.connect(other.fixture.userId, START);
          expect(await run()).toBe("waiting");
          expect(members.asked).toEqual([]);
          expect(other.members.asked).toEqual([]);
        });
        await members.connect(fixture.userId, START);
        expect(await run()).toBe("drafted");
        expect(members.asked).toEqual([fixture.userId]);
      });
    });

    test("with a key the cloud writes at once when no computer can, and the record says why", async () => {
      await withAgreedAuthor({ key: true, changes: 3 }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [
          away = panic("Missing signal"),
          failing = panic("Missing signal"),
          malformed = panic("Missing signal"),
        ] = signalIds;
        expect(await run({ signalId: away })).toBe("drafted");
        await members.connect(fixture.userId, START);
        expect(await run({ signalId: failing, answer: { fails: true } })).toBe(
          "drafted",
        );
        expect(
          await run({ signalId: malformed, answer: { object: { a: 1 } } }),
        ).toBe("drafted");
        expect(await writtenOn(db, fixture.organizationId)).toEqual([
          { target: "cloud", fallbackReason: "desktop_not_connected" },
          { target: "cloud", fallbackReason: "desktop_refused" },
          { target: "cloud", fallbackReason: "invalid_result" },
        ]);
        // An absent computer costs nothing, a failed run one call of its own.
        expect(await startedCalls(db, fixture)).toBe(5);
      });
    });

    test("without a key a draft waits two days for a computer, keeps its tries, and is dropped then", async () => {
      await withAgreedAuthor({ key: false, changes: 2 }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [
          early = panic("Missing signal"),
          late = panic("Missing signal"),
        ] = signalIds;
        for (const signalId of signalIds) {
          // db-await-in-loop: two drafts, each its own try
          expect(await run({ signalId })).toBe("waiting");
          expect(await jobOf(db, signalId)).toEqual({
            attempts: 0,
            proposalId: null,
          });
          expect(await waitingUntil(db, signalId)).toEqual({
            waitsUntil: hours(48),
            runAt: hours(48),
          });
        }
        expect(await startedCalls(db, fixture)).toBe(0);
        expect(await isRung(db, early, hours(47))).toBe(false);

        await members.connect(fixture.userId, hours(47));
        expect(await isRung(db, early, hours(47))).toBe(true);
        expect(await run({ signalId: early, at: hours(47) })).toBe("drafted");
        await members.disconnect(fixture.userId);
        expect(await run({ signalId: late, at: hours(47) })).toBe("waiting");
        expect(await waitingUntil(db, late)).toMatchObject({
          waitsUntil: hours(48),
        });

        await members.connect(fixture.userId, hours(49));
        expect(await run({ signalId: late, at: hours(49) })).toBe("idle");
        expect(await jobOf(db, late)).toBeUndefined();
        expect(await proposalsOf(db, late)).toEqual([]);
        // The change stays in the inbox, and the audit log says what became of it.
        expect(await fixture.signalIds()).toContain(late);
        expect(
          await db
            .select({ action: auditLogs.action })
            .from(auditLogs)
            .where(eq(auditLogs.resourceId, late)),
        ).toContainEqual({ action: AUDIT_ACTION.CANCEL });
      });
    });

    test("a computer that gets ready while a worker looks for one is not missed", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        const { generateOnComputer } = members.computers();
        await members.connect(fixture.userId, START);
        expect(
          await draft(db, {
            fixture,
            signalId,
            at: START.toISOString(),
            computers: {
              generateOnComputer,
              readComputer: async () => {
                await members.connect(fixture.userId, START);
                return { type: "gap", gap: { type: "not_connected" } };
              },
            },
          }),
        ).toBe("waiting");
        expect(await isRung(db, signalId, START)).toBe(true);
      });
    });

    test("a key saved while a draft waits lets the cloud write it at once", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, run, signalIds } = world;
        expect(await run()).toBe("waiting");
        await takeLawSuggestions(db, fixture.organizationId);
        expect(
          await isRung(db, signalIds[0] ?? panic("Missing signal"), hours(1)),
        ).toBe(true);
        expect(await run({ at: hours(1) })).toBe("drafted");
        expect(await writtenOn(db, fixture.organizationId)).toEqual([
          { target: "cloud", fallbackReason: "desktop_not_connected" },
        ]);
      });
    });

    test.each([
      {
        change: "stops",
        act: async (members: LawMembers, userId: SafeId<"user">) => {
          expect(await members.stop(userId, START)).toMatchObject({
            state: { pausedUntil: "2098-02-02T00:00:00.000Z" },
            cancelRunId: expect.any(String),
          });
        },
      },
      {
        change: "takes the agreement back",
        act: async (members: LawMembers, userId: SafeId<"user">) => {
          expect(await members.decline(userId, START)).toMatchObject({
            state: { answer: "declined", running: "idle" },
            cancelRunId: expect.any(String),
          });
        },
      },
      {
        change: "leaves",
        act: async (members: LawMembers, userId: SafeId<"user">) => {
          await members.leave(userId);
        },
      },
      {
        change: "loses the right to edit",
        act: async (members: LawMembers, userId: SafeId<"user">) => {
          await members.setRole(userId, "member");
        },
      },
    ])(
      "an answer of a member who $change meanwhile is dropped, and the next member writes it",
      async ({ act }) => {
        await withAgreedAuthor({ key: true }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          const [signalId = panic("Missing signal")] = signalIds;
          const [first, next] = [await members.add(), await members.add()];
          await members.agree(first, START);
          await members.connect(first, START);
          expect(
            await run({
              answer: {
                meanwhile: async (userId) => await act(members, userId),
              },
            }),
          ).toBe("member_ended");
          expect(await proposalsOf(db, signalId)).toEqual([]);
          expect(await jobOf(db, signalId)).toEqual({
            attempts: 0,
            proposalId: null,
          });
          await members.agree(next, START);
          await members.connect(next, START);
          expect(await run()).toBe("drafted");
          expect(members.asked).toEqual([first, next]);
          expect(await writtenOn(db, fixture.organizationId)).toEqual([
            { target: "desktop", fallbackReason: null },
          ]);
        });
      },
    );

    test("a member who stopped takes none until the next UTC day, and stopping needs an agreement", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        const { userId } = fixture;
        await members.connect(userId, START);
        await members.stop(userId, START);
        expect(await run()).toBe("waiting");
        const nextDay = new Date("2098-02-02T00:00:00Z");
        expect(await waitingUntil(db, signalId)).toMatchObject({
          runAt: nextDay,
        });
        // A ready computer of a member who stopped wakes nothing.
        await members.connect(userId, hours(1));
        expect(await isRung(db, signalId, hours(1))).toBe(false);
        expect(await run({ at: nextDay })).toBe("drafted");
        const colleague = await members.add();
        expect(await members.stop(colleague, START)).toBeNull();
      });
    });

    test("an agreement is stored on the revision last read, and taking it back on any", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members } = world;
        const { userId } = fixture;
        const before = await members.read(userId, START);
        expect(before.answer).toBe("agreed");
        await members.decline(userId, START);
        const after = await members.read(userId, START);
        expect(after).toMatchObject({ answer: "declined" });
        expect(after.revision).not.toBe(before.revision);
        await members.agree(userId, START);
        expect(await members.storedAnswers()).toHaveLength(1);
        await db
          .delete(agentSkillLawMemberSettings)
          .where(eq(agentSkillLawMemberSettings.userId, userId));
        expect(await members.read(userId, START)).toMatchObject({
          answer: "never_asked",
          revision: null,
        });
      });
    });

    test("the time behind the day's limit does not count as waiting: twenty changes all get written", async () => {
      const changes = 20;
      await withAgreedAuthor({ key: false, changes }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        for (const signalId of signalIds) {
          // db-await-in-loop: every draft finds no computer first
          expect(await run({ signalId })).toBe("waiting");
        }
        const days = changes / MAX_LAW_SUGGESTION_CALLS_PER_DAY;
        for (let day = 0; day < days; day += 1) {
          const at = hours(24 * day + 1);
          // db-await-in-loop: one day after the other
          await members.connect(fixture.userId, at);
          for (const signalId of signalIds) {
            // db-await-in-loop: the day's calls are counted in order
            await run({ signalId, at });
          }
          expect(await startedCalls(db, fixture)).toBe(
            MAX_LAW_SUGGESTION_CALLS_PER_DAY,
          );
        }
        expect(await writtenOn(db, fixture.organizationId)).toHaveLength(
          changes,
        );
      });
    }, 60_000); // timeout: twenty changes each find no computer, then are drafted over four days

    test("a member's computer writes one draft at a time", async () => {
      await withAgreedAuthor({ key: false, changes: 2 }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [
          first = panic("Missing signal"),
          second = panic("Missing signal"),
        ] = signalIds;
        await members.connect(fixture.userId, START);
        let beside: string | undefined;
        expect(
          await run({
            signalId: first,
            answer: {
              meanwhile: async () => {
                beside = await run({ signalId: second });
              },
            },
          }),
        ).toBe("drafted");
        expect(beside).toBe("waiting");
        // The first one's end makes the second due again.
        expect(await isRung(db, second, START)).toBe(true);
        expect(await run({ signalId: second })).toBe("drafted");
      });
    });
  },
);
