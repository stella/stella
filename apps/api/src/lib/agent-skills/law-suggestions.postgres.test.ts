import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";
import { createTestClock } from "@stll/test-kit";

import {
  agentSkillLawJobs,
  agentSkillProposals,
  agentSkills,
  aiExecutionRecords,
  auditLogs,
  desktopRunnerRuns,
  featureEnrolments,
  organizationSettings,
} from "@/api/db/schema";
import updateLawSuggestions from "@/api/handlers/organization-settings/law-suggestions/update";
import reviewSkillProposal from "@/api/handlers/skills/proposals/review";
import { actionComputerSide } from "@/api/lib/ai-execution/action-place";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import * as analytics from "@/api/lib/analytics/tanstack-ai";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import * as runnerRuntime from "@/api/lib/desktop-runner/runtime";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withActionAdmission } from "@/api/lib/rate-limit/action-admission";
import * as admission from "@/api/lib/rate-limit/model-action-admission";
import { assertModelDispatchScope } from "@/api/lib/rate-limit/model-dispatch-admission";
import * as provider from "@/api/lib/tanstack-ai-generate";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  connectCompletionComputer,
  createComputerBell,
  createComputerControl,
  serveCompletions,
} from "@/api/tests/helpers/completion-computer";
import { runDispatchCheck } from "@/api/tests/helpers/dispatch-check";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { lawMembersOf } from "@/api/tests/helpers/law-member-computers";
import {
  answeredInCloud,
  LAW_REVISION,
  seedCitingSkill,
  takeLawSuggestions,
} from "@/api/tests/helpers/law-suggestions";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { runDueSkillLawPublication, runSkillLawDraft } from "./law-proposals";
import {
  lawSuggestionsUsedToday,
  MAX_LAW_SUGGESTION_CALLS_PER_DAY,
} from "./law-suggestions";

const FIRST_DAY = "2098-02-01T06:00:00Z";
const NEXT_DAY = "2098-02-02T06:00:00Z";

type Fixture = Awaited<ReturnType<typeof seedCitingSkill>>;

const jobsOf = async (
  db: GatedTestDb,
  organizationId: SafeId<"organization">,
) =>
  await db
    .select({
      signalId: agentSkillLawJobs.signalId,
      proposalId: agentSkillLawJobs.proposalId,
      attempts: agentSkillLawJobs.attempts,
    })
    .from(agentSkillLawJobs)
    .where(eq(agentSkillLawJobs.organizationId, organizationId));

/** What the watch did for the organization's signals, as its audit log says. */
const signalEventsOf = async (
  db: GatedTestDb,
  organizationId: SafeId<"organization">,
) =>
  await db
    .select({
      action: auditLogs.action,
      resourceId: auditLogs.resourceId,
      metadata: auditLogs.metadata,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, organizationId),
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.SIGNAL),
      ),
    )
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));

/** Runs one job and counts the model calls it starts. */
const worker = (fixture: Fixture, failing = false) => {
  const calls: string[] = [];
  return {
    calls,
    run: async (db: GatedTestDb, signalId: SafeId<"signal">, at: string) =>
      await runSkillLawDraft({
        db,
        legislationDb: fixture.legislationDb,
        signalId,
        now: () => new Date(at),
        generate: async ({ beforeEachDispatch }) => {
          await runDispatchCheck(beforeEachDispatch);
          calls.push(signalId);
          if (failing) {
            throw new TypeError("Completion unavailable");
          }
          return await Promise.resolve(answeredInCloud(LAW_REVISION));
        },
      }),
  };
};

/** The member's own computer: agents are on, and it answers what it is asked. */
const connectMemberComputer = async (db: GatedTestDb, member: RunOwner) => {
  await db
    .insert(featureEnrolments)
    .values({ ...member, featureId: DESKTOP_RUNNER_FEATURE_ID });
  const store = { db: asTestRaw<TestDatabase>(db), now: createTestClock().now };
  const bell = createComputerBell();
  const runBell = createLocalRunBell();
  const binding = await connectCompletionComputer(store, member);
  const runtime = spyOn(
    runnerRuntime,
    "getDesktopRunnerControl",
  ).mockReturnValue({
    control: createComputerControl(store, bell),
    runBell,
  });
  const { received, stop } = serveCompletions(store, {
    binding,
    behaviours: { type: "answer", text: JSON.stringify(LAW_REVISION) },
    runBell,
    bell,
  });
  return {
    received,
    stop: async () => {
      runtime.mockRestore();
      await stop();
    },
  };
};

const contextOf = ({ organizationId, userId, scopedDb, safeDb }: Fixture) => ({
  memberRole: sessionMemberRole("owner"),
  user: { id: userId },
  session: { activeOrganizationId: organizationId },
  scopedDb,
  safeDb,
  audit: auditRecorderDouble(),
});

const flip = async (fixture: Fixture, enabled: boolean) =>
  await updateLawSuggestions.handler(
    createTestHandlerContext<
      Parameters<typeof updateLawSuggestions.handler>[0]
    >({ ...contextOf(fixture), body: { enabled } }),
  );

const withCitingSkill = async (
  run: (options: {
    db: GatedTestDb;
    secondDb: GatedTestDb;
    fixture: Fixture;
  }) => Promise<void>,
  kind?: "dated" | "undated",
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient();
      const { db: secondDb } = openClient();
      const fixture = await seedCitingSkill(db, kind);
      try {
        await run({ db, secondDb, fixture });
      } finally {
        await fixture.cleanup();
      }
    },
  );

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "law suggestions of an organization",
  () => {
    test.each([
      { name: "nothing stored", state: null },
      { name: "only a key", state: { key: true, since: null } },
      {
        name: "only the switch",
        state: { key: false, since: "yesterday" },
      },
    ] as const)("$name makes nothing", async ({ state }) => {
      await withCitingSkill(async ({ db, fixture }) => {
        if (state !== null) {
          await takeLawSuggestions(db, fixture.organizationId, state);
        }
        await fixture.history.publish();
        expect(await fixture.watch()).toEqual({
          acknowledged: 1,
          inserted: 0,
          deferred: 0,
        });
        expect(await fixture.signalIds()).toEqual([]);
        expect(await jobsOf(db, fixture.organizationId)).toEqual([]);
      });
    });

    test.each(["dated", "undated"] as const)(
      "a %s change from before the switch is left alone",
      async (kind) => {
        await withCitingSkill(async ({ db, fixture }) => {
          await fixture.history.publish();
          await takeLawSuggestions(db, fixture.organizationId, {
            key: true,
            since: "now",
          });
          expect(await fixture.watch()).toMatchObject({
            acknowledged: 1,
            inserted: 0,
          });
          await fixture.history.publish({
            from: kind === "dated" ? "2100-01-01" : null,
            text: "(1) Odvolání se podává do dvaceti dnů.",
          });
          expect(await fixture.watch()).toMatchObject({ inserted: 1 });
        }, kind);
      },
    );

    test("a draft goes to the provider with the organization's own key, never to the computer of a member who did not agree", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId } = fixture;
        await takeLawSuggestions(db, organizationId);
        await fixture.history.publish();
        await fixture.watch();
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const member = { organizationId, userId: fixture.userId };
        const computer = await connectMemberComputer(db, member);
        const sent: Parameters<
          typeof provider.generateTanStackObjectForTask
        >[0][] = [];
        const createAdmitter = admission.createModelActionAdmitter;
        const admitters = spyOn(
          admission,
          "createModelActionAdmitter",
        ).mockImplementation((options) =>
          createAdmitter({
            ...options,
            admit: async (action) =>
              await withActionAdmission({ ...action, enabled: false }),
          }),
        );
        const metering = spyOn(analytics, "createTanStackAIAnalyticsCallbacks");
        const cloud = spyOn(
          provider,
          "generateTanStackObjectForTask",
        ).mockImplementation(async (options) => {
          // As the generation layer does before it resolves a model.
          assertModelDispatchScope(options);
          await runDispatchCheck(options.beforeEachDispatch);
          sent.push(options);
          return LAW_REVISION;
        });
        try {
          // The computer would take this kind of action from its member.
          expect(
            await actionComputerSide(customerCompletionDeps(fixture.safeDb), {
              ...member,
              actionKind: "skills.suggest-law-change",
            }),
          ).toMatchObject({ type: "computer" });
          expect(
            await runSkillLawDraft({
              db,
              legislationDb: fixture.legislationDb,
              signalId,
              now: () => new Date(FIRST_DAY),
            }),
          ).toBe("drafted");
          expect(computer.received).toEqual([]);
          expect(
            await db
              .select({ runId: desktopRunnerRuns.runId })
              .from(desktopRunnerRuns)
              .where(eq(desktopRunnerRuns.organizationId, organizationId)),
          ).toEqual([]);
          // The proposal says where it was written, and why there.
          expect(
            await db
              .select({
                target: aiExecutionRecords.target,
                actionKind: aiExecutionRecords.actionKind,
                fallbackReason: aiExecutionRecords.fallbackReason,
                proposalId: aiExecutionRecords.agentSkillProposalId,
                signalId: agentSkillProposals.lawSignalId,
              })
              .from(aiExecutionRecords)
              .innerJoin(
                agentSkillProposals,
                eq(
                  agentSkillProposals.id,
                  aiExecutionRecords.agentSkillProposalId,
                ),
              )
              .where(eq(aiExecutionRecords.organizationId, organizationId)),
          ).toEqual([
            {
              target: "cloud",
              actionKind: "skills.suggest-law-change",
              fallbackReason: "no_acting_member",
              proposalId: expect.any(String),
              signalId,
            },
          ]);
          expect(sent).toHaveLength(1);
          const [request = panic("Missing request")] = sent;
          expect(request.userId).toBeNull();
          expect(request.orgAIConfig?.providers).toEqual([
            expect.objectContaining({ provider: "google", apiKey: "own-key" }),
          ]);
          // The member is still the one admitted and metered.
          expect(admitters).toHaveBeenCalledWith(
            expect.objectContaining(member),
          );
          expect(metering).toHaveBeenCalledWith(
            expect.objectContaining({
              usageMetering: expect.objectContaining(member),
            }),
          );
          // The proof ends with the action that minted it.
          expect(() => {
            assertModelDispatchScope(request);
          }).toThrow("Model dispatch outlived the action that admitted it");
        } finally {
          for (const spy of [admitters, metering, cloud]) {
            spy.mockRestore();
          }
          await computer.stop();
        }
      });
    });

    test("without a key, the computer of a member who agreed writes the draft, and no provider is asked", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId, userId } = fixture;
        const member = { organizationId, userId };
        const now = new Date(FIRST_DAY);
        await takeLawSuggestions(db, organizationId, { key: false });
        await lawMembersOf(db, organizationId).agree(userId, now);
        await fixture.history.publish();
        await fixture.watch();
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const computer = await connectMemberComputer(db, member);
        const createAdmitter = admission.createModelActionAdmitter;
        const admitters = spyOn(
          admission,
          "createModelActionAdmitter",
        ).mockImplementation((options) =>
          createAdmitter({
            ...options,
            admit: async (action) =>
              await withActionAdmission({ ...action, enabled: false }),
          }),
        );
        const cloud = spyOn(provider, "generateTanStackObjectForTask");
        try {
          expect(
            await runSkillLawDraft({
              db,
              legislationDb: fixture.legislationDb,
              signalId,
              now: () => now,
            }),
          ).toBe("drafted");
          expect(cloud).not.toHaveBeenCalled();
          expect(computer.received).toHaveLength(1);
          const runs = await db
            .select({
              runId: desktopRunnerRuns.runId,
              userId: desktopRunnerRuns.userId,
            })
            .from(desktopRunnerRuns)
            .where(eq(desktopRunnerRuns.organizationId, organizationId));
          expect(runs).toEqual([{ runId: expect.any(String), userId }]);
          expect(
            await db
              .select({
                target: aiExecutionRecords.target,
                runId: aiExecutionRecords.runId,
                signalId: agentSkillProposals.lawSignalId,
              })
              .from(aiExecutionRecords)
              .innerJoin(
                agentSkillProposals,
                eq(
                  agentSkillProposals.id,
                  aiExecutionRecords.agentSkillProposalId,
                ),
              )
              .where(eq(aiExecutionRecords.organizationId, organizationId)),
          ).toEqual([
            {
              target: "desktop",
              runId: runs.at(0)?.runId ?? null,
              signalId,
            },
          ]);
          // The computer is free again.
          expect(
            await lawMembersOf(db, organizationId).storedAnswers(),
          ).toMatchObject([{ runningRunId: null, runningUntil: null }]);
        } finally {
          admitters.mockRestore();
          cloud.mockRestore();
          await computer.stop();
        }
      });
    });

    test("two workers start five calls a day; the rest wait with their tries", async () => {
      const waiting = 2;
      await withCitingSkill(async ({ db, secondDb, fixture }) => {
        const { organizationId } = fixture;
        await takeLawSuggestions(db, organizationId);
        for (
          let days = 1;
          days <= MAX_LAW_SUGGESTION_CALLS_PER_DAY + waiting;
          days += 1
        ) {
          // db-await-in-loop: every stored wording is a change of its own
          await fixture.history.publish({
            text: `(1) Odvolání se podává do dnů: ${"I".repeat(days)}.`,
          });
          // db-await-in-loop: the watch reads the wording current at the time
          expect(await fixture.watch()).toMatchObject({ inserted: 1 });
        }
        const signalIds = await fixture.signalIds();
        const { calls, run } = worker(fixture);
        const first = await Promise.all(
          signalIds.map(
            async (signalId, index) =>
              await run(index % 2 === 0 ? db : secondDb, signalId, FIRST_DAY),
          ),
        );
        expect(first.filter((outcome) => outcome === "drafted")).toHaveLength(
          MAX_LAW_SUGGESTION_CALLS_PER_DAY,
        );
        expect(calls).toHaveLength(MAX_LAW_SUGGESTION_CALLS_PER_DAY);
        const drafts = (await jobsOf(db, organizationId)).filter(
          ({ proposalId }) => proposalId === null,
        );
        expect(drafts.map(({ attempts }) => attempts)).toEqual(
          Array.from({ length: waiting }, () => 0),
        );
        for (const { signalId } of drafts) {
          // db-await-in-loop: the day is used up, then the next one starts
          expect(await run(db, signalId, "2098-02-01T23:59:59Z")).toBe("idle");
          // db-await-in-loop: the day is used up, then the next one starts
          expect(await run(db, signalId, NEXT_DAY)).toBe("drafted");
        }
        expect(calls).toHaveLength(signalIds.length);
      });
    });

    test("the settings say the day is used up at the fifth call, until the next day or the switch goes off", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId, scopedDb } = fixture;
        await takeLawSuggestions(db, organizationId);
        await fixture.history.publish();
        await fixture.watch();
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const { run } = worker(fixture, true);
        // Read as a member, whose role sees only its own organization's day.
        const usedUp = async (at: string) =>
          await scopedDb(
            async (tx) =>
              await lawSuggestionsUsedToday(tx, {
                organizationId,
                now: new Date(at),
              }),
          );
        const seen = [];
        for (const at of [
          "2098-02-01T00:00:00Z",
          "2098-02-01T03:00:00Z",
          "2098-02-01T06:00:00Z",
          "2098-02-01T09:00:00Z",
          "2098-02-01T12:00:00Z",
        ]) {
          // db-await-in-loop: each try follows the delay of the one before
          expect(await run(db, signalId, at)).toBe("generation_failed");
          // db-await-in-loop: the count after this try
          seen.push(await usedUp(at));
        }
        expect(seen).toEqual([
          null,
          null,
          null,
          null,
          MAX_LAW_SUGGESTION_CALLS_PER_DAY,
        ]);
        expect(await signalEventsOf(db, organizationId)).toEqual(
          Array.from(
            { length: MAX_LAW_SUGGESTION_CALLS_PER_DAY },
            (_, index) => ({
              action: AUDIT_ACTION.EXECUTE,
              resourceId: signalId,
              metadata: {
                skillId: fixture.skillId,
                operation: "law_suggestion",
                day: "2098-02-01",
                startedCalls: index + 1,
              },
            }),
          ),
        );
        expect(await usedUp("2098-02-01T23:59:59Z")).toBe(
          MAX_LAW_SUGGESTION_CALLS_PER_DAY,
        );
        expect(await usedUp("2098-02-02T00:00:00Z")).toBeNull();
        expect(await flip(fixture, false)).toEqual({ enabled: false });
        expect(await usedUp("2098-02-01T23:59:59Z")).toBeNull();
      });
    });

    test("failed calls use up the day, then the tries", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        await takeLawSuggestions(db, fixture.organizationId);
        await fixture.history.publish();
        await fixture.watch();
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const { calls, run } = worker(fixture, true);
        const outcomes = [];
        for (const at of [
          "2098-02-01T00:00:00Z",
          "2098-02-01T03:00:00Z",
          "2098-02-01T06:00:00Z",
          "2098-02-01T09:00:00Z",
          "2098-02-01T12:00:00Z",
          "2098-02-01T15:00:00Z",
          "2098-02-02T00:00:00Z",
          "2098-02-02T06:00:00Z",
        ]) {
          // db-await-in-loop: each try follows the delay of the one before
          outcomes.push(await run(db, signalId, at));
        }
        expect(outcomes).toEqual([
          ...Array.from(
            { length: MAX_LAW_SUGGESTION_CALLS_PER_DAY },
            () => "generation_failed",
          ),
          "idle",
          "generation_failed",
          "exhausted",
        ]);
        expect(calls).toHaveLength(MAX_LAW_SUGGESTION_CALLS_PER_DAY + 1);
      });
    });

    test("without the key a draft waits with its tries, and starts once it is back", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId } = fixture;
        await takeLawSuggestions(db, organizationId);
        await fixture.history.publish();
        await fixture.watch();
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const { calls, run } = worker(fixture);
        const storeKey = async (key: boolean) =>
          await takeLawSuggestions(db, organizationId, {
            key,
            since: "yesterday",
          });
        await storeKey(false);
        expect(await run(db, signalId, FIRST_DAY)).toBe("idle");
        expect(calls).toEqual([]);
        expect(await jobsOf(db, organizationId)).toEqual([
          { signalId, proposalId: null, attempts: 0 },
        ]);
        await storeKey(true);
        expect(await run(db, signalId, FIRST_DAY)).toBe("drafted");
      });
    });

    test("a draft waiting when the switch goes off never starts, not even once it is on again", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId } = fixture;
        await takeLawSuggestions(db, organizationId);
        await fixture.history.publish();
        await fixture.watch();
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const { calls, run } = worker(fixture);
        expect(await flip(fixture, false)).toEqual({ enabled: false });
        expect(await flip(fixture, true)).toEqual({ enabled: true });
        expect(await run(db, signalId, FIRST_DAY)).toBe("idle");
        expect(calls).toEqual([]);
        expect(await jobsOf(db, organizationId)).toEqual([]);
        // Asked again, the dropped draft is not cancelled twice.
        expect(await run(db, signalId, NEXT_DAY)).toBe("idle");
        expect(await signalEventsOf(db, organizationId)).toEqual([
          {
            action: AUDIT_ACTION.CANCEL,
            resourceId: signalId,
            metadata: { skillId: fixture.skillId, operation: "law_suggestion" },
          },
        ]);
      });
    });

    test("an accepted change is published on its day with the switch off and the key gone", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId, skillId } = fixture;
        await takeLawSuggestions(db, organizationId);
        await fixture.history.publish();
        await fixture.watch();
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const { run } = worker(fixture);
        expect(await run(db, signalId, FIRST_DAY)).toBe("drafted");
        const [proposal = panic("Missing proposal")] = await db
          .select({ id: agentSkillProposals.id })
          .from(agentSkillProposals)
          .where(eq(agentSkillProposals.lawSignalId, signalId));
        await reviewSkillProposal.handler(
          createTestHandlerContext<
            Parameters<typeof reviewSkillProposal.handler>[0]
          >({
            ...contextOf(fixture),
            params: { skillId, proposalId: proposal.id },
            body: { decision: "scheduled" },
          }),
        );
        expect(await flip(fixture, false)).toEqual({ enabled: false });
        await takeLawSuggestions(db, organizationId, {
          key: false,
          since: null,
        });
        const publish = async (at: string) =>
          await runDueSkillLawPublication({
            db,
            legislationDb: fixture.legislationDb,
            signalId,
            now: new Date(at),
          });
        expect(await publish(NEXT_DAY)).toBe("idle");
        expect(await publish("2098-12-31T23:00:00Z")).toBe("published");
        const [skill] = await db
          .select({ body: agentSkills.body })
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId));
        expect(skill?.body).toBe(LAW_REVISION.replacements.join("\n"));
      });
    });

    test("without a key, the switch turns on while AI actions may run on members' computers", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId } = fixture;
        await takeLawSuggestions(db, organizationId, {
          key: false,
          since: null,
        });
        expect(await flip(fixture, true)).toEqual({ enabled: true });
        const [settings] = await db
          .select({ since: organizationSettings.lawSuggestionsEnabledAt })
          .from(organizationSettings)
          .where(eq(organizationSettings.organizationId, organizationId));
        expect(settings).toEqual({ since: expect.any(Date) });
      });
    });

    test.each([
      { computers: "preferred", outcome: "drafted" },
      { computers: "off", outcome: "idle" },
    ] as const)(
      "a key removed while suggestions are on, with members' computers $computers: $outcome with an agreed member",
      async ({ computers, outcome }) => {
        await withCitingSkill(async ({ db, fixture }) => {
          const { organizationId, userId } = fixture;
          const now = new Date(FIRST_DAY);
          const members = lawMembersOf(db, organizationId);
          await takeLawSuggestions(db, organizationId);
          await members.agree(userId, now);
          await members.connect(userId, now);
          await fixture.history.publish();
          await fixture.watch();
          const [signalId = panic("Missing signal")] =
            await fixture.signalIds();
          await takeLawSuggestions(db, organizationId, {
            key: false,
            computers,
          });
          expect(
            await runSkillLawDraft({
              db,
              legislationDb: fixture.legislationDb,
              signalId,
              now: () => now,
              ...members.computers(),
              generate: () => panic("There is no key for a cloud model"),
            }),
          ).toBe(outcome);
          expect(members.asked).toEqual(outcome === "drafted" ? [userId] : []);
        });
      },
    );

    test("the switch stays usable for turning off once the key is gone", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId } = fixture;
        await takeLawSuggestions(db, organizationId, {
          key: false,
          since: "yesterday",
          computers: "off",
        });
        expect(await flip(fixture, false)).toEqual({ enabled: false });
        expect(await flip(fixture, true)).toMatchObject({
          code: 403,
          response: { code: AI_FAILURE_CODES.own_key_required },
        });
        const [settings] = await db
          .select({ since: organizationSettings.lawSuggestionsEnabledAt })
          .from(organizationSettings)
          .where(eq(organizationSettings.organizationId, organizationId));
        expect(settings).toEqual({ since: null });
      });
    });
  },
);
