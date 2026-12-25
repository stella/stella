import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  agentSkillLawJobs,
  agentSkillProposals,
  agentSkills,
  organizationSettings,
} from "@/api/db/schema";
import updateLawSuggestions from "@/api/handlers/organization-settings/law-suggestions/update";
import reviewSkillProposal from "@/api/handlers/skills/proposals/review";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  LAW_REVISION,
  seedCitingSkill,
  takeLawSuggestions,
} from "@/api/tests/helpers/law-suggestions";

import { runSkillLawProposal } from "./law-proposals";
import { MAX_LAW_SUGGESTION_CALLS_PER_DAY } from "./law-suggestions";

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

/** Runs one job and counts the model calls it starts. */
const worker = (fixture: Fixture, failing = false) => {
  const calls: string[] = [];
  return {
    calls,
    run: async (db: GatedTestDb, signalId: SafeId<"signal">, at: string) =>
      await runSkillLawProposal({
        db,
        legislationDb: fixture.legislationDb,
        signalId,
        now: new Date(at),
        generate: async () => {
          calls.push(signalId);
          if (failing) {
            throw new TypeError("Completion unavailable");
          }
          return await Promise.resolve(LAW_REVISION);
        },
      }),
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
        expect(await run(db, signalId, NEXT_DAY)).toBe("idle");
        expect(await run(db, signalId, "2098-12-31T23:00:00Z")).toBe(
          "published",
        );
        const [skill] = await db
          .select({ body: agentSkills.body })
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId));
        expect(skill?.body).toBe(LAW_REVISION.replacements.join("\n"));
      });
    });

    test("the switch stays usable for turning off once the key is gone", async () => {
      await withCitingSkill(async ({ db, fixture }) => {
        const { organizationId } = fixture;
        await takeLawSuggestions(db, organizationId, {
          key: false,
          since: "yesterday",
        });
        expect(await flip(fixture, false)).toEqual({ enabled: false });
        expect(await flip(fixture, true)).toMatchObject({
          code: 403,
          response: { code: "own_key_required" },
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
