import { panic, Result, TaggedError } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";

import { SIGNAL_STATUS } from "@stll/api-contract/signals";
import { withTestConfig } from "@stll/test-state";

import {
  agentSkillLawJobs,
  agentSkillLawMemberSettings,
  agentSkillProposals,
  agentSkills,
  aiExecutionRecords,
  auditLogs,
  signals,
} from "@/api/db/schema";
import { env } from "@/api/env";
import updateSwitch from "@/api/handlers/organization-settings/law-suggestions/update";
import stop from "@/api/handlers/organization-settings/my-law-suggestions/stop/create";
import * as executionRecords from "@/api/lib/ai-execution/execution-records";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import * as runnerRuntime from "@/api/lib/desktop-runner/runtime";
import * as failureReports from "@/api/lib/observability/observe-failure";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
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
import {
  CITED,
  LAW_REVISION,
  takeLawSuggestions,
} from "@/api/tests/helpers/law-suggestions";
import { ownerContext } from "@/api/tests/helpers/law-suggestions-workflow";
import { requireAssignedSeats } from "@/api/tests/helpers/organization-usage-limits";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

import * as lawEvent from "./law-member-computer-event";
import * as lawComputers from "./law-member-computers";
import { LAW_DRAFT_MS } from "./law-proposal-draft";
import { DRAFT_LEASE_MS } from "./law-proposals";
import { chooseLawComputer } from "./law-suggestion-computer";
import { ringDueLawSuggestions } from "./law-suggestion-queue";
import { readLawDraftWait } from "./law-suggestion-status";
import * as lawSuggestions from "./law-suggestions";

const { MAX_LAW_SUGGESTION_CALLS_PER_DAY, settleIdleDrafts } = lawSuggestions;
const { wakeWaitingLawDrafts } = lawComputers;

class FixtureFailure extends TaggedError("FixtureFailure")<{
  message: string;
}> {}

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
        expect(await waitingUntil(db, late)).toEqual(
          expect.objectContaining({ waitsUntil: hours(48) }),
        );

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
      {
        change: "turns off agents on their computer",
        act: async (members: LawMembers, userId: SafeId<"user">) => {
          await members.setAgents(userId, "off");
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

    test.each(["computer", "cloud"] as const)(
      "an answer of the %s is not stored once the switch went off, also when it is on again",
      async (place) => {
        for (const since of [null, "now"] as const) {
          // db-await-in-loop: one organization per case
          await withAgreedAuthor({ key: true }, async (world) => {
            const { db, fixture, members, signalIds } = world;
            const { organizationId, userId } = fixture;
            const [signalId = panic("Missing signal")] = signalIds;
            const meanwhile = async () => {
              await takeLawSuggestions(db, organizationId, { since });
            };
            if (place === "computer") {
              await members.connect(userId, START);
            }
            expect(
              await draft(db, {
                fixture,
                signalId,
                computers: members.computers({ meanwhile }),
                ...(place === "cloud" ? { meanwhile } : {}),
              }),
            ).toBe("switched_off");
            expect(await proposalsOf(db, signalId)).toEqual([]);
            expect(await jobOf(db, signalId)).toBeUndefined();
            expect(
              await db
                .select({ action: auditLogs.action })
                .from(auditLogs)
                .where(eq(auditLogs.resourceId, signalId)),
            ).toContainEqual({ action: AUDIT_ACTION.CANCEL });
            expect(await members.read(userId, START)).toMatchObject({
              running: "idle",
            });
          });
        }
      },
    );

    test("an answer from a computer is not stored once the organization keeps actions off computers, and the cloud writes it", async () => {
      await withAgreedAuthor({ key: true }, async (world) => {
        const { db, fixture, members, run } = world;
        await members.connect(fixture.userId, START);
        expect(
          await run({
            answer: {
              meanwhile: async () => {
                await takeLawSuggestions(db, fixture.organizationId, {
                  computers: "off",
                });
              },
            },
          }),
        ).toBe("member_ended");
        expect(await writtenOn(db, fixture.organizationId)).toEqual([]);
        expect(await run()).toBe("drafted");
        expect(await writtenOn(db, fixture.organizationId)).toEqual([
          { target: "cloud", fallbackReason: "organization_disallows" },
        ]);
      });
    });

    test("an answer from the computer of a member who may no longer use AI is not stored", async () => {
      await withTestConfig(env, async (testState) => {
        await withAgreedAuthor({ key: false }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          await members.connect(fixture.userId, START);
          const undo: (() => Promise<void>)[] = [];
          try {
            expect(
              await run({
                answer: {
                  meanwhile: async () => {
                    undo.push(
                      await requireAssignedSeats(fixture.organizationId),
                    );
                    testState.setConfig("FEATURE_ORG_ACCESS_STATE", true);
                  },
                },
              }),
            ).toBe("member_ended");
          } finally {
            await Promise.all(undo.map(async (remove) => await remove()));
          }
          expect(
            await proposalsOf(db, signalIds[0] ?? panic("Missing signal")),
          ).toEqual([]);
        });
      });
    });

    test.each(["Stop", "the organization's switch"] as const)(
      "%s cancels the run on the member's computer",
      async (ending) => {
        await withAgreedAuthor({ key: false }, async (world) => {
          const { db, fixture, members, run } = world;
          const { organizationId, userId } = fixture;
          type Cancel = { owner: unknown; runId: string };
          const cancelled = Promise.withResolvers<Cancel>();
          type Runtime = ReturnType<
            typeof runnerRuntime.getDesktopRunnerControl
          >;
          const runtime = spyOn(
            runnerRuntime,
            "getDesktopRunnerControl",
          ).mockReturnValue(
            asTestRaw<Runtime>({
              control: {
                cancelRun: async (asked: Cancel) => {
                  cancelled.resolve(asked);
                  return await Promise.resolve(Result.ok(null));
                },
              },
            }),
          );
          await members.connect(userId, START);
          let runId: string | null | undefined;
          let during: unknown;
          try {
            await run({
              answer: {
                meanwhile: async () => {
                  [{ runId } = { runId: null }] = await db
                    .select({ runId: agentSkillLawMemberSettings.runningRunId })
                    .from(agentSkillLawMemberSettings)
                    .where(eq(agentSkillLawMemberSettings.userId, userId));
                  const context = ownerContext(fixture);
                  if (ending === "Stop") {
                    await stop.handler(
                      createTestHandlerContext<
                        Parameters<typeof stop.handler>[0]
                      >(context),
                    );
                  } else {
                    await updateSwitch.handler(
                      createTestHandlerContext<
                        Parameters<typeof updateSwitch.handler>[0]
                      >({ ...context, body: { enabled: false } }),
                    );
                  }
                  await cancelled.promise;
                  during = await members.read(userId, START);
                },
              },
            });
          } finally {
            runtime.mockRestore();
          }
          expect(runId).toEqual(expect.any(String));
          expect(during).toMatchObject({ running: "idle" });
          expect(await cancelled.promise).toEqual({
            owner: { organizationId, userId },
            runId: runId ?? "",
          });
        });
      },
    );

    test("a draft nobody can take gets an end, and is dropped then", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        await members.decline(fixture.userId, START);
        expect(await run()).toBe("idle");
        expect(await isRung(db, signalId, START)).toBe(false);
        expect(await waitingUntil(db, signalId)).toEqual(
          expect.objectContaining({ waitsUntil: hours(48) }),
        );
        // A later watch leaves the first end alone.
        expect(await isRung(db, signalId, hours(20))).toBe(false);
        expect(await waitingUntil(db, signalId)).toEqual(
          expect.objectContaining({ waitsUntil: hours(48) }),
        );
        await isRung(db, signalId, hours(48));
        expect(await jobOf(db, signalId)).toBeUndefined();
        expect(await fixture.signalIds()).toContain(signalId);
      });
    });

    test.each([
      {
        ending: "stops",
        act: async (members: LawMembers, userId: SafeId<"user">, at: Date) => {
          await members.stop(userId, at);
        },
      },
      {
        ending: "declines",
        act: async (members: LawMembers, userId: SafeId<"user">, at: Date) => {
          await members.decline(userId, at);
        },
      },
      {
        ending: "leaves",
        act: async (members: LawMembers, userId: SafeId<"user">) => {
          await members.leave(userId);
        },
      },
    ])(
      "the first end stays when a member $ending during the run: two days in all",
      async ({ act }) => {
        await withAgreedAuthor({ key: false }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          const [signalId = panic("Missing signal")] = signalIds;
          expect(await run()).toBe("waiting");
          for (const at of [hours(20), hours(40)]) {
            // db-await-in-loop: one member after the other
            const userId = await members.add();
            // db-await-in-loop: one member after the other
            await members.agree(userId, at);
            // db-await-in-loop: one member after the other
            await members.connect(userId, at);
            expect(
              // db-await-in-loop: one member after the other
              await run({
                at,
                answer: {
                  meanwhile: async () => await act(members, userId, at),
                },
              }),
            ).toBe("member_ended");
            // db-await-in-loop: one member after the other
            expect(await waitingUntil(db, signalId)).toEqual(
              expect.objectContaining({ waitsUntil: hours(48) }),
            );
          }
          expect(members.asked).not.toContain(fixture.userId);
          await isRung(db, signalId, hours(48));
          expect(await jobOf(db, signalId)).toBeUndefined();
        });
      },
    );

    test("without a key, a failed run is tried again within the two days only", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        expect(await run()).toBe("waiting");
        const late = new Date(hours(48).getTime() - 60_000);
        await members.connect(fixture.userId, late);
        expect(await run({ at: late, answer: { fails: true } })).toBe(
          "computer_failed",
        );
        // Its own end made nothing due again.
        expect(await isRung(db, signalId, late)).toBe(false);
        expect(await waitingUntil(db, signalId)).toEqual({
          waitsUntil: hours(48),
          runAt: hours(48),
        });
        await isRung(db, signalId, hours(48));
        expect(await jobOf(db, signalId)).toBeUndefined();
      });
    });

    test("a run that began within the two days may still be answered after them", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        expect(await run()).toBe("waiting");
        const late = new Date(hours(48).getTime() - 60_000);
        await members.connect(fixture.userId, late);
        expect(
          await run({
            at: late,
            answer: {
              meanwhile: async () => {
                expect(await isRung(db, signalId, hours(48))).toBe(false);
                // One being written waits for nothing.
                const wait = await readLawDraftWait({
                  organizationId: fixture.organizationId,
                  of: { signalId },
                  now: hours(48),
                });
                expect(wait.unwrap()).toBeNull();
              },
            },
          }),
        ).toBe("drafted");
      });
    });

    test.each([
      { askAgain: "soon", due: new Date(START.getTime() + 5 * 60_000) },
      { askAgain: "tomorrow", due: new Date("2098-02-02T00:00:00Z") },
    ] as const)(
      "a call refused before the run is made again $askAgain, wakes nothing and tells nobody",
      async ({ askAgain, due }) => {
        await withAgreedAuthor({ key: false, changes: 2 }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          await members.connect(fixture.userId, START);
          const told = spyOn(lawEvent, "announceLawComputerChanged");
          try {
            for (const signalId of signalIds) {
              expect(
                // db-await-in-loop: two drafts, each its own try
                await run({ signalId, answer: { refused: () => askAgain } }),
              ).toBe("waiting");
            }
            expect(told).not.toHaveBeenCalled();
          } finally {
            told.mockRestore();
          }
          const before = new Date(due.getTime() - 1);
          for (const signalId of signalIds) {
            // db-await-in-loop: two drafts, each its own row
            expect(await isRung(db, signalId, before)).toBe(false);
            // db-await-in-loop: two drafts, each its own row
            expect(await waitingUntil(db, signalId)).toEqual({
              waitsUntil: hours(48),
              runAt: due,
            });
            // db-await-in-loop: two drafts, each its own row
            expect(await jobOf(db, signalId)).toMatchObject({ attempts: 0 });
          }
          expect(await startedCalls(db, fixture)).toBe(0);
          expect(await run({ at: due })).toBe("drafted");
        });
      },
    );

    test("when a member's call is refused, the next ready member's computer writes it", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run } = world;
        const colleague = await members.add();
        await members.connect(fixture.userId, START);
        await members.agree(colleague, START);
        await members.connect(colleague, START);
        expect(
          await run({
            answer: {
              refused: (userId) => (userId === fixture.userId ? "soon" : null),
            },
          }),
        ).toBe("drafted");
        expect(members.asked).toEqual([colleague]);
        expect(await startedCalls(db, fixture)).toBe(1);
      });
    });

    test("a run the computer names after the switch went off does not go on", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        await members.connect(fixture.userId, START);
        let wrote = false;
        await run({
          answer: {
            beforeTaken: async () => {
              await takeLawSuggestions(db, fixture.organizationId, {
                since: null,
              });
            },
            meanwhile: async () => {
              wrote = true;
              await Promise.resolve();
            },
          },
        });
        expect(members.asked).toEqual([fixture.userId]);
        expect(wrote).toBe(false);
        expect(await proposalsOf(db, signalId)).toEqual([]);
        expect(await members.read(fixture.userId, START)).toMatchObject({
          running: "idle",
        });
      });
    });

    test("a failed run's draft shows as waiting again once its lease is over", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        await members.connect(fixture.userId, START);
        expect(await run({ answer: { fails: true } })).toBe("computer_failed");
        const wait = async (now: Date) =>
          (
            await readLawDraftWait({
              organizationId: fixture.organizationId,
              of: { signalId },
              now,
            })
          ).unwrap();
        expect(await wait(START)).toBeNull();
        expect(await wait(new Date(START.getTime() + DRAFT_LEASE_MS))).toEqual(
          hours(48),
        );
      });
    });

    test("a start that fails tells its caller the failure itself, and holds no computer", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        await members.connect(fixture.userId, START);
        const failure = new FixtureFailure({ message: "The count failed" });
        const count = spyOn(
          lawSuggestions,
          "startLawSuggestionCall",
        ).mockRejectedValue(failure);
        let told: unknown;
        try {
          await draft(db, {
            fixture,
            signalId,
            computers: {
              readComputer: members.computers().readComputer,
              generateOnComputer: async ({ beforeEachDispatch }) => {
                const started = await Result.tryPromise({
                  try: async () => await beforeEachDispatch(),
                  catch: (cause) => cause,
                });
                told = started.isErr() ? started.error : started.value;
                return Result.err({
                  gap: { type: "failed" },
                  askAgain: "soon",
                });
              },
            },
          });
          expect(count).toHaveBeenCalledTimes(1);
        } finally {
          count.mockRestore();
        }
        expect(told).toBe(failure);
        expect(await startedCalls(db, fixture)).toBe(0);
        // The hold was stored before the count, and went back with it.
        expect(await members.read(fixture.userId, START)).toMatchObject({
          running: "idle",
        });
      });
    });

    test("a draft that fails after its run began ends the run once and tells the failure itself", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { fixture, members, run } = world;
        await members.connect(fixture.userId, START);
        const failure = new FixtureFailure({ message: "Unreadable answer" });
        const changed = spyOn(lawEvent, "announceLawComputerChanged");
        try {
          const drafted = await Result.tryPromise({
            try: async () =>
              await run({
                answer: {
                  object: {
                    ...LAW_REVISION,
                    get summary() {
                      return abortTransaction(failure);
                    },
                  },
                },
              }),
            catch: (cause) => cause,
          });
          expect(drafted.isErr() ? drafted.error : drafted.value).toBe(failure);
          // Once when the run began, once when it ended.
          expect(changed).toHaveBeenCalledTimes(2);
        } finally {
          changed.mockRestore();
        }
        expect(members.asked).toEqual([fixture.userId]);
        expect(await members.read(fixture.userId, START)).toMatchObject({
          running: "idle",
        });
      });
    });

    test.each(["drafting", "saving"] as const)(
      "a failure while %s is told even when what ends its run fails too, which is reported",
      async (step) => {
        await withAgreedAuthor({ key: false }, async (world) => {
          const { fixture, members, run } = world;
          await members.connect(fixture.userId, START);
          const failure = new FixtureFailure({ message: "The first failure" });
          const ending = new FixtureFailure({ message: "Nothing was woken" });
          using reported = spyOn(failureReports, "observeFailure");
          using woken = spyOn(
            lawComputers,
            "wakeWaitingLawDrafts",
          ).mockRejectedValue(ending);
          using record = spyOn(executionRecords, "recordAIExecution");
          if (step === "saving") {
            record.mockRejectedValue(failure);
          }
          const drafted = await Result.tryPromise({
            try: async () =>
              await run({
                answer:
                  step === "saving"
                    ? {}
                    : {
                        object: {
                          ...LAW_REVISION,
                          get summary() {
                            return abortTransaction(failure);
                          },
                        },
                      },
              }),
            catch: (cause) => cause,
          });
          expect(drafted.isErr() ? drafted.error : drafted.value).toBe(failure);
          expect(record).toHaveBeenCalledTimes(step === "saving" ? 1 : 0);
          expect(woken).toHaveBeenCalledTimes(1);
          expect(reported.mock.calls.map(([error]) => error)).toEqual([ending]);
          expect(await members.read(fixture.userId, START)).toMatchObject({
            running: "idle",
          });
        });
      },
    );

    test.each([
      { outcome: "unchanged", replacements: [CITED], saved: 0 },
      {
        outcome: "drafted",
        replacements: LAW_REVISION.replacements,
        saved: 1,
      },
    ])(
      "$outcome stays the outcome when what ends its run fails, which is reported",
      async ({ outcome, replacements, saved }) => {
        await withAgreedAuthor({ key: false }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          const [signalId = panic("Missing signal")] = signalIds;
          await members.connect(fixture.userId, START);
          const ending = new FixtureFailure({ message: "Nothing was woken" });
          using reported = spyOn(failureReports, "observeFailure");
          using woken = spyOn(
            lawComputers,
            "wakeWaitingLawDrafts",
          ).mockRejectedValue(ending);
          expect(
            await run({
              answer: { object: { ...LAW_REVISION, replacements } },
            }),
          ).toBe(outcome);
          expect(woken).toHaveBeenCalledTimes(1);
          expect(reported.mock.calls.map(([error]) => error)).toEqual([ending]);
          expect(await proposalsOf(db, signalId)).toHaveLength(saved);
          expect(await members.read(fixture.userId, START)).toMatchObject({
            running: "idle",
          });
        });
      },
    );

    test.each([{ key: true }, { key: false }])(
      "a calculated figure saves no proposal and ends as one to look at (own key: $key)",
      async ({ key }) => {
        await withAgreedAuthor({ key }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          const [signalId = panic("Missing signal")] = signalIds;
          await db
            .update(signals)
            .set({
              evidence: sql`jsonb_set(${signals.evidence}, '{now}', to_jsonb('Nejvýše 3 × 106 Bq.'::text))`,
            })
            .where(eq(signals.id, signalId));
          await members.connect(fixture.userId, START);
          const line = CITED.replace("do 15 dnů", "do 3 000 000 Bq");
          expect(
            await run({
              answer: { object: { ...LAW_REVISION, replacements: [line] } },
            }),
          ).toBe("figure_unclear");
          expect(await proposalsOf(db, signalId)).toHaveLength(0);
          expect(await jobOf(db, signalId)).toBeUndefined();
          const [signal] = await db
            .select({ status: signals.status })
            .from(signals)
            .where(eq(signals.id, signalId));
          expect(signal).toEqual({ status: SIGNAL_STATUS.NEW });
        });
      },
    );

    test("a worker whose draft another one took meanwhile starts no run and costs no call", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        const { generateOnComputer, readComputer } = members.computers();
        let beside: string | undefined;
        await members.connect(fixture.userId, START);
        expect(
          await draft(db, {
            fixture,
            signalId,
            at: START.toISOString(),
            computers: {
              generateOnComputer,
              readComputer: async (member) => {
                const side = await readComputer(member);
                await wakeWaitingLawDrafts(db, member, START);
                beside = await run();
                return side;
              },
            },
          }),
        ).toBe("member_ended");
        expect(beside).toBe("drafted");
        expect(await proposalsOf(db, signalId)).toHaveLength(1);
        expect(await startedCalls(db, fixture)).toBe(1);
        expect(await members.read(fixture.userId, START)).toMatchObject({
          running: "idle",
        });
      });
    });

    test.each(["the same computer", "another computer"] as const)(
      "a lease that runs out during a run gives the draft to %s, and the late answer is dropped",
      async (second) => {
        await withAgreedAuthor({ key: false }, async (world) => {
          const { db, fixture, members, run, signalIds } = world;
          const [signalId = panic("Missing signal")] = signalIds;
          const later = new Date(START.getTime() + DRAFT_LEASE_MS);
          const colleague = await members.add();
          await members.connect(fixture.userId, START);
          let beside: string | undefined;
          expect(
            await run({
              answer: {
                meanwhile: async () => {
                  if (second === "another computer") {
                    await members.disconnect(fixture.userId);
                    await members.agree(colleague, later);
                    await members.connect(colleague, later);
                  }
                  beside = await run({ at: later });
                },
              },
            }),
          ).toBe(second === "the same computer" ? "member_ended" : "lost");
          expect(beside).toBe("drafted");
          expect(members.asked).toEqual([
            fixture.userId,
            second === "the same computer" ? fixture.userId : colleague,
          ]);
          expect(await proposalsOf(db, signalId)).toHaveLength(1);
          expect(await startedCalls(db, fixture)).toBe(2);
        });
      },
    );

    test("a page of members who may not edit hides nobody behind it", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members } = world;
        const readers = [
          await members.add("member"),
          await members.add("member"),
          await members.add("member"),
        ];
        const editor = await members.add();
        for (const userId of [...readers, editor]) {
          // db-await-in-loop: a handful of fixture members
          await members.agree(userId, START);
          // db-await-in-loop: a handful of fixture members
          await members.connect(userId, START);
        }
        // Whoever never wrote one goes before the editor, who did.
        await db
          .update(agentSkillLawMemberSettings)
          .set({ lastRunAt: START })
          .where(eq(agentSkillLawMemberSettings.userId, editor));
        const { readComputer } = members.computers();
        expect(
          await chooseLawComputer(db, {
            organizationId: fixture.organizationId,
            authorId: fixture.userId,
            mayEdit: async (userId) =>
              await Promise.resolve(!readers.includes(userId)),
            readComputer,
            now: START,
            page: 2,
          }),
        ).toMatchObject({ type: "member", member: { userId: editor } });
      });
    });

    test("dropping several drafts and waking them lock them in one order", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          await withAgreedAuthor({ key: false, changes: 2 }, async (world) => {
            const { fixture, members, run, signalIds } = world;
            for (const signalId of signalIds) {
              // db-await-in-loop: two drafts, each its own try
              expect(await run({ signalId })).toBe("waiting");
            }
            const [first = panic("Missing signal")] = signalIds.toSorted();
            const last = signalIds.toSorted().at(-1) ?? panic("Missing signal");
            const observer = openClient().sql;
            const waker = openClient({ max: 1 });
            const watcher = openClient({ max: 1 });
            const pidOf = async (client: typeof waker) =>
              (
                await client.sql<
                  { pid: number }[]
                >`SELECT pg_backend_pid() AS pid`
              ).at(0)?.pid ?? panic("Missing backend pid");
            const [holdingPid, waitingPid] = [
              await pidOf(waker),
              await pidOf(watcher),
            ];
            const jobs = agentSkillLawJobs;
            // A row written last is read last: a scan meets the other one first.
            await world.db
              .update(jobs)
              .set({ attempts: sql`${jobs.attempts}` })
              .where(eq(jobs.signalId, first));
            let settled: Promise<void> | undefined;
            await waker.db.transaction(async (tx) => {
              await tx
                .select({ id: jobs.signalId })
                .from(jobs)
                .where(eq(jobs.signalId, first))
                .for("update");
              settled = watcher.db.transaction(async (watch) => {
                await settleIdleDrafts(watch, hours(49));
              });
              await waitForBlockedPid(observer, { holdingPid, waitingPid });
              await tx
                .select({ id: jobs.signalId })
                .from(jobs)
                .where(eq(jobs.signalId, last))
                .for("update");
            });
            await settled;
            expect(await jobOf(world.db, first)).toBeUndefined();
            expect(await jobOf(world.db, last)).toBeUndefined();
            expect(members.asked).toEqual([]);
            expect(await fixture.signalIds()).toHaveLength(2);
          });
        },
      );
    });

    test("a member who stopped takes none until the next UTC day, and stopping needs an agreement", async () => {
      await withAgreedAuthor({ key: false }, async (world) => {
        const { db, fixture, members, run, signalIds } = world;
        const [signalId = panic("Missing signal")] = signalIds;
        const { userId } = fixture;
        await members.connect(userId, START);
        await members.stop(userId, START);
        expect(await run()).toBe("waiting");
        const nextDay = new Date("2098-02-02T00:00:00Z");
        expect(await waitingUntil(db, signalId)).toEqual(
          expect.objectContaining({ runAt: nextDay }),
        );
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
