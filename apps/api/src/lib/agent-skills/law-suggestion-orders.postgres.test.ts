import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, isNull, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  agentSkillLawJobs,
  agentSkillProposals,
  aiExecutionRecords,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { lawMembersOf } from "@/api/tests/helpers/law-member-computers";
import {
  answeredInCloud,
  LAW_REVISION,
  seedCitingSkill,
  takeLawSuggestions,
} from "@/api/tests/helpers/law-suggestions";

import { runSkillLawDraft } from "./law-proposals";
import { ringDueLawSuggestions } from "./law-suggestion-queue";
import { MAX_LAW_SUGGESTION_CALLS_PER_DAY } from "./law-suggestions";

const START_MS = Date.parse("2098-02-01T06:00:00Z");
const MINUTE_MS = 60_000;
/** Longer than the lease of a first try. */
const LEASE_OVER_MINUTES = 16;
/** The skill's author, two administrators, and nobody else. */
const MEMBERS = 3;
const MAX_CHANGES = 8;

const memberIndex = fc.nat({ max: MEMBERS - 1 });

/** What happens beside the workers: to members, computers, settings and time. */
const worldAction = fc.oneof(
  fc.record({
    type: fc.constantFrom(
      "agree",
      "agree",
      "connect",
      "connect",
      "disconnect",
      "decline",
      "stop",
      "leave",
      "lose-edit",
      "agents-off",
      "agents-on",
    ),
    member: memberIndex,
  }),
  fc.record({ type: fc.constant("switch"), on: fc.boolean() }),
  fc.record({ type: fc.constant("key"), stored: fc.boolean() }),
  fc.record({
    type: fc.constant("computers"),
    allowed: fc.constantFrom(true, true, false),
  }),
  fc.record({
    type: fc.constant("clock"),
    minutes: fc.constantFrom(
      1,
      LEASE_OVER_MINUTES,
      180,
      24 * 60,
      47 * 60,
      49 * 60,
    ),
  }),
);
type WorldAction = typeof worldAction extends fc.Arbitrary<infer T> ? T : never;

const workerAnswer = fc.constantFrom(
  "revision",
  "revision",
  "revision",
  "nothing",
  "refused-today",
  "refused-for-now",
);

/** When a call refused before its run is made again. */
const REFUSALS = {
  "refused-today": "tomorrow",
  "refused-for-now": "soon",
} as const;

/** A worker takes a ring: the newest one, or one that was taken before. */
const workerAction = fc.record({
  type: fc.constant("work"),
  ring: fc.constantFrom("next", "next", "next", "again"),
  answer: workerAnswer,
  /** What happens between the run's start and its answer. */
  during: fc.array(
    fc.oneof(
      worldAction,
      fc.record({ type: fc.constant("second-worker"), answer: workerAnswer }),
      // Something the running call needs goes: its member's part, or a switch.
      fc.record({
        type: fc.constant("against-run"),
        gone: fc.constantFrom(
          "decline",
          "stop",
          "agents-off",
          "computers",
          "switch",
        ),
      }),
      // The lease runs out before another worker comes.
      fc.record({ type: fc.constant("take-over"), answer: workerAnswer }),
      fc.record({ type: fc.constant("watch") }),
    ),
    { maxLength: 3 },
  ),
});

const action = fc.oneof(
  { weight: 5, arbitrary: workerAction },
  { weight: 3, arbitrary: worldAction },
  { weight: 3, arbitrary: fc.record({ type: fc.constant("change") }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("watch") }) },
);
type Action = typeof action extends fc.Arbitrary<infer T> ? T : never;
type WorkerAction = Extract<Action, { type: "work" }>;

/** What the test knows of a member, kept apart from the stored rows. */
type KnownMember = {
  userId: SafeId<"user">;
  agreed: boolean;
  stoppedUntil: number;
  mayEdit: boolean;
  connected: boolean;
  /** Their own "Agents on your computer" switch. */
  agents: boolean;
  /** Counts what ends a run: a stop, a decline, leaving, a lost right. */
  endings: number;
};

type Run = { signalId: SafeId<"signal">; order: number } & (
  | { place: "cloud" }
  | { place: "computer"; member: KnownMember; endings: number }
);

const createWorld = async (db: GatedTestDb) => {
  const fixture = await seedCitingSkill(db);
  const { organizationId } = fixture;
  const members = lawMembersOf(db, organizationId);
  // Somebody has to own the organization once its other members left.
  await members.add("owner");
  const known: KnownMember[] = [];
  for (const userId of [
    fixture.userId,
    await members.add(),
    await members.add(),
  ]) {
    known.push({
      userId,
      agreed: false,
      stoppedUntil: 0,
      mayEdit: true,
      connected: false,
      agents: false,
      endings: 0,
    });
  }
  const state = {
    now: START_MS,
    on: true,
    key: false,
    /** Whether the organization lets actions run on members' computers. */
    computers: true,
    changes: 0,
    runs: 0,
    /** Time the day's limit held drafts back, which is no waiting. */
    heldBackMs: 0,
    /** Counts the times a key was there, under which nothing waits. */
    keyed: 0,
  };
  const rings: SafeId<"signal">[] = [];
  const taken: SafeId<"signal">[] = [];
  const callsByDay = new Map<string, number>();
  /** The newest run of each signal, whichever worker started it. */
  const newest = new Map<SafeId<"signal">, number>();
  /** When each waiting draft's time ends, as first seen. */
  const ends = new Map<
    SafeId<"signal">,
    { at: number; heldBackMs: number; keyed: number }
  >();
  const now = () => new Date(state.now);

  const store = async () => {
    await takeLawSuggestions(db, organizationId, {
      key: state.key,
      since: state.on ? "yesterday" : null,
      computers: state.computers ? "preferred" : "off",
    });
  };
  await store();

  const started = (run: Run): Run => {
    const day = now().toISOString().slice(0, 10);
    const calls = (callsByDay.get(day) ?? 0) + 1;
    callsByDay.set(day, calls);
    expect(calls).toBeLessThanOrEqual(MAX_LAW_SUGGESTION_CALLS_PER_DAY);
    if (calls === MAX_LAW_SUGGESTION_CALLS_PER_DAY) {
      state.heldBackMs += Date.parse(`${day}T24:00:00Z`) - state.now;
    }
    expect(state.on).toBe(true);
    newest.set(run.signalId, run.order);
    return run;
  };

  const act = async (step: WorldAction) => {
    switch (step.type) {
      case "switch":
        state.on = step.on;
        await store();
        return;
      case "key":
        state.key = step.stored;
        state.keyed += 1;
        await store();
        return;
      case "computers":
        state.computers = step.allowed;
        await store();
        return;
      case "clock":
        state.now += step.minutes * MINUTE_MS;
        return;
      case "agree":
      case "agents-off":
      case "agents-on":
      case "connect":
      case "decline":
      case "disconnect":
      case "leave":
      case "lose-edit":
      case "stop":
        break;
    }
    const person = known[step.member] ?? panic("Unknown member");
    const { userId } = person;
    if (!person.mayEdit && step.type !== "disconnect") {
      return;
    }
    switch (step.type) {
      case "agree":
        await members.agree(userId, now());
        person.agreed = true;
        return;
      case "connect":
        // Connecting turns agents on, as a connected computer needs them.
        if (!person.connected) {
          person.agents = true;
        }
        await members.connect(userId, now());
        person.connected = true;
        return;
      case "agents-off":
      case "agents-on":
        person.agents = step.type === "agents-on";
        await members.setAgents(userId, person.agents ? "on" : "off");
        return;
      case "disconnect":
        await members.disconnect(userId);
        person.connected = false;
        return;
      case "decline":
        await members.decline(userId, now());
        person.agreed = false;
        person.endings += 1;
        return;
      case "stop":
        await members.stop(userId, now());
        if (person.agreed) {
          person.stoppedUntil = Date.parse(
            `${now().toISOString().slice(0, 10)}T24:00:00Z`,
          );
          person.endings += 1;
        }
        return;
      case "leave":
        await members.leave(userId);
        person.mayEdit = false;
        person.agreed = false;
        person.endings += 1;
        return;
      case "lose-edit":
        await members.setRole(userId, "member");
        // The author still edits their own team skill as a plain member.
        if (userId !== fixture.userId) {
          person.mayEdit = false;
          person.endings += 1;
        }
        return;
      default:
        step satisfies never;
        panic("Unknown step");
    }
  };

  const watch = async () => {
    const result = await ringDueLawSuggestions({
      db,
      now: now(),
      ring: async (signalId) => {
        rings.push(signalId);
        await Promise.resolve();
      },
    });
    result.unwrap();
    // The watch leaves nothing past its time, and nothing that nobody can take
    // without a time.
    const somebody = state.computers && known.some(({ agreed }) => agreed);
    for (const row of state.key ? [] : await waiting()) {
      if (row.runAt > now()) {
        continue;
      }
      if (row.waitsUntil !== null) {
        expect(row.waitsUntil.getTime()).toBeGreaterThan(state.now);
      } else {
        expect(somebody).toBe(true);
      }
    }
  };

  /** The drafts without a proposal, as stored. */
  const waiting = async () =>
    await db
      .select({
        signalId: agentSkillLawJobs.signalId,
        runAt: agentSkillLawJobs.runAt,
        waitsUntil: agentSkillLawJobs.waitsUntil,
      })
      .from(agentSkillLawJobs)
      .where(
        and(
          eq(agentSkillLawJobs.organizationId, organizationId),
          isNull(agentSkillLawJobs.proposalId),
        ),
      );

  /** Two days in all: the first end stands, but for time held back. */
  const checkEnds = async () => {
    for (const { signalId, waitsUntil } of await waiting()) {
      const { heldBackMs, keyed } = state;
      const first = ends.get(signalId);
      if (first?.keyed === keyed && !state.key) {
        expect(waitsUntil?.getTime()).toBe(
          first.at + heldBackMs - first.heldBackMs,
        );
      } else if (waitsUntil === null) {
        ends.delete(signalId);
      } else {
        const at = waitsUntil.getTime();
        ends.set(signalId, { at, heldBackMs, keyed });
      }
    }
  };

  const work = async ({ ring, answer, during }: WorkerAction) => {
    if (ring === "next" && rings.length === 0) {
      await watch();
    }
    const signalId =
      ring === "next" ? (rings.pop() ?? taken.at(-1)) : taken.at(-1);
    if (signalId === undefined) {
      return;
    }
    taken.push(signalId);
    const own: { run: Run | null } = { run: null };
    const { keyed } = state;
    const meanwhile = async () => {
      for (const step of during) {
        switch (step.type) {
          case "against-run": {
            const { gone } = step;
            const { run } = own;
            if (gone === "switch") {
              // db-await-in-loop: the steps of one order
              await act({ type: gone, on: false });
            } else if (gone === "computers") {
              // db-await-in-loop: the steps of one order
              await act({ type: gone, allowed: false });
            } else {
              const writer =
                run?.place === "computer" ? known.indexOf(run.member) : 0;
              // db-await-in-loop: the steps of one order
              await act({ type: gone, member: writer });
            }
            break;
          }
          case "take-over":
          case "second-worker":
            if (step.type === "take-over") {
              state.now += LEASE_OVER_MINUTES * MINUTE_MS;
            }
            // db-await-in-loop: the steps of one order
            await work({
              type: "work",
              ring: "again",
              answer: step.answer,
              during: [],
            });
            break;
          case "watch":
            // db-await-in-loop: the steps of one order
            await watch();
            break;
          case "agents-off":
          case "agents-on":
          case "agree":
          case "clock":
          case "computers":
          case "connect":
          case "decline":
          case "disconnect":
          case "key":
          case "leave":
          case "lose-edit":
          case "stop":
          case "switch":
            // db-await-in-loop: the steps of one order
            await act(step);
        }
      }
    };
    const refusal =
      answer === "refused-today" || answer === "refused-for-now"
        ? REFUSALS[answer]
        : null;
    const fake = members.computers({
      meanwhile,
      fails: answer === "nothing",
      refused: () => refusal,
    });
    const outcome = await runSkillLawDraft({
      db,
      legislationDb: fixture.legislationDb,
      signalId,
      now,
      readComputer: fake.readComputer,
      generateOnComputer: async (input, runTaken) =>
        await fake.generateOnComputer(input, async (runId) => {
          const person =
            known.find(({ userId }) => userId === input.userId) ??
            panic("A stranger's computer was asked");
          expect(person).toMatchObject({ agreed: true, mayEdit: true });
          expect(person.stoppedUntil).toBeLessThanOrEqual(state.now);
          state.runs += 1;
          own.run = started({
            signalId,
            order: state.runs,
            place: "computer",
            member: person,
            endings: person.endings,
          });
          return await runTaken(runId);
        }),
      generate: async ({ beforeEachDispatch }) => {
        const allowed = await beforeEachDispatch();
        if (allowed.isErr()) {
          return Result.err(allowed.error);
        }
        expect(state.key).toBe(true);
        state.runs += 1;
        own.run = started({ signalId, order: state.runs, place: "cloud" });
        await meanwhile();
        return answer !== "revision"
          ? Result.err(new TypeError("Completion unavailable"))
          : answeredInCloud(LAW_REVISION);
      },
    });
    if (outcome === "waiting") {
      // No run began, so nothing this try did makes its draft due again.
      const left = (await waiting()).find((row) => row.signalId === signalId);
      expect(left?.runAt.getTime() ?? Infinity).toBeGreaterThan(state.now);
    }
    if (outcome !== "drafted") {
      // Whatever became of the try, its draft still has an end.
      const left = (await waiting()).find((row) => row.signalId === signalId);
      if (own.run !== null && !state.key && state.keyed === keyed && left) {
        expect(left.waitsUntil).not.toBeNull();
      }
      return;
    }
    expect(state.on).toBe(true);
    const run = own.run ?? panic("A proposal was stored without a run");
    // Only the newest try saves: an older one lost its lease.
    expect(run.order).toBe(newest.get(signalId) ?? 0);
    if (run.place === "computer") {
      expect(run.member).toMatchObject({
        agreed: true,
        mayEdit: true,
        agents: true,
      });
      expect(state.computers).toBe(true);
      expect(run.member.endings).toBe(run.endings);
    }
    const [record] = await db
      .select({ target: aiExecutionRecords.target })
      .from(aiExecutionRecords)
      .innerJoin(
        agentSkillProposals,
        eq(agentSkillProposals.id, aiExecutionRecords.agentSkillProposalId),
      )
      .where(eq(agentSkillProposals.lawSignalId, signalId));
    expect(record?.target).toBe(run.place === "computer" ? "desktop" : "cloud");
  };

  return {
    step: async (next: Action) => {
      switch (next.type) {
        case "change":
          if (state.changes < MAX_CHANGES) {
            state.changes += 1;
            await fixture.history.publish({
              text: `(1) Odvolání se podává do dnů: ${"I".repeat(state.changes)}.`,
            });
            await fixture.watch();
          }
          break;
        case "watch":
          await watch();
          break;
        case "work":
          await work(next);
          break;
        case "agents-off":
        case "agents-on":
        case "agree":
        case "clock":
        case "computers":
        case "connect":
        case "decline":
        case "disconnect":
        case "key":
        case "leave":
        case "lose-edit":
        case "stop":
        case "switch":
          await act(next);
      }
      await checkEnds();
      const doubled = await db
        .select({ signalId: agentSkillProposals.lawSignalId })
        .from(agentSkillProposals)
        .where(eq(agentSkillProposals.organizationId, organizationId))
        .groupBy(agentSkillProposals.lawSignalId)
        .having(sql`count(*) > 1`);
      expect(doubled).toEqual([]);
    },
    cleanup: async () => {
      await fixture.cleanup();
      await members.cleanup();
    },
  };
};

/** Orders that reach a save often enough start with somebody to write. */
const STARTS: Record<"computer" | "key" | "nobody", readonly Action[]> = {
  computer: [
    { type: "agree", member: 0 },
    { type: "connect", member: 0 },
    { type: "change" },
    { type: "watch" },
  ],
  key: [{ type: "key", stored: true }, { type: "change" }, { type: "watch" }],
  nobody: [],
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "law suggestions in any order of events",
  () => {
    test("one proposal per change at most, only from who agrees and may edit, five calls a day, two days of waiting in all", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          await assertProperty(
            "one proposal per change at most, only from who agrees and may edit, five calls a day, two days of waiting in all",
            fc.asyncProperty(
              fc.constantFrom("computer", "computer", "key", "nobody"),
              fc.array(action, { minLength: 8, maxLength: 24 }),
              async (start, steps) => {
                const world = await createWorld(db);
                try {
                  for (const step of [...STARTS[start], ...steps]) {
                    // db-await-in-loop: the steps of one order
                    await world.step(step);
                  }
                } finally {
                  await world.cleanup();
                }
              },
            ),
            { numRuns: 40 },
          );
        },
      );
    }, 180_000); // timeout: forty random orders of events, each on an organization of its own
  },
);
