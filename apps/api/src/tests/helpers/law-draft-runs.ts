import { panic } from "better-result";
import { asc, eq, sql } from "drizzle-orm";

import {
  agentSkillCitations,
  agentSkillLawCallDays,
  agentSkillLawJobs,
  agentSkillProposals,
  organizationSettings,
  signals,
} from "@/api/db/schema";
import { runSkillLawDraft } from "@/api/lib/agent-skills/law-proposals";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { runDispatchCheck } from "@/api/tests/helpers/dispatch-check";
import {
  answeredInCloud,
  LAW_REVISION,
  seedCitingSkill,
  takeLawSuggestions,
} from "@/api/tests/helpers/law-suggestions";

/** When a draft runs unless the test says otherwise. */
export const DRAFT_START = "2098-02-01T06:00:00Z";

type Fixture = Awaited<ReturnType<typeof seedCitingSkill>>;
type Client = Parameters<
  Parameters<typeof withGatedTestClients>[1]
>[0]["openClient"];

/** Spread worker inputs over earlier UTC days. The switch predates every
 * signal, while the workers themselves still compete on a single day. */
export const seedWorkerSignals = async (
  db: GatedTestDb,
  fixture: Fixture,
  changes: number,
) => {
  const signalsPerDay = 3;
  const earlierDays = Math.floor((changes - 1) / signalsPerDay);
  if (earlierDays > 0) {
    await db
      .update(organizationSettings)
      .set({
        lawSuggestionsEnabledAt: sql`${organizationSettings.lawSuggestionsEnabledAt} - ${earlierDays} * interval '24 hours'`,
      })
      .where(eq(organizationSettings.organizationId, fixture.organizationId));
  }
  for (let change = 1; change <= changes; change += 1) {
    if (change > 1 && (change - 1) % signalsPerDay === 0) {
      // db-await-in-loop: move earlier signals back one UTC day before the next watch
      await db
        .update(signals)
        .set({ createdAt: sql`${signals.createdAt} - interval '24 hours'` })
        .where(eq(signals.organizationId, fixture.organizationId));
    }
    // db-await-in-loop: every stored wording is a change of its own
    await fixture.history.publish({
      text: `(1) Odvolání se podává do dnů: ${"I".repeat(change)}.`,
    });
    // db-await-in-loop: the watch reads the wording current at the time
    const result = await fixture.watch();
    if (result.inserted !== 1) {
      panic("Expected one law signal per wording");
    }
  }
};

/** An organization with suggestions on and `changes` signals waiting. */
export const seedWaiting = async (
  db: GatedTestDb,
  changes: number,
  /** What makes the organization's suggestions run; its own AI key by default. */
  start = async ({ organizationId }: Fixture) => {
    await takeLawSuggestions(db, organizationId);
  },
) => {
  const fixture = await seedCitingSkill(db);
  await start(fixture);
  await seedWorkerSignals(db, fixture, changes);
  return fixture;
};

export const withWaiting = async (
  run: (options: {
    db: GatedTestDb;
    openClient: Client;
    fixture: Fixture;
    signalId: SafeId<"signal">;
  }) => Promise<void>,
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedWaiting(db, 1);
      try {
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        await run({ db, openClient, fixture, signalId });
      } finally {
        await fixture.cleanup();
      }
    },
  );

type DraftOptions = {
  fixture: Fixture;
  signalId: SafeId<"signal">;
  at?: string;
  /** What happens while the model answers. */
  meanwhile?: () => Promise<void>;
  /** When the answer needs a second request: the time that one leaves. */
  repairedAt?: string;
  /** The members' computers; without them the running service's are read. */
  computers?: Pick<
    Parameters<typeof runSkillLawDraft>[0],
    "generateOnComputer" | "readComputer"
  >;
};

export const draft = async (
  db: GatedTestDb,
  {
    fixture,
    signalId,
    at = DRAFT_START,
    meanwhile,
    repairedAt,
    computers,
  }: DraftOptions,
) => {
  let current = at;
  return await runSkillLawDraft({
    db,
    legislationDb: fixture.legislationDb,
    signalId,
    now: () => new Date(current),
    ...computers,
    generate: async ({ beforeEachDispatch }) => {
      await runDispatchCheck(beforeEachDispatch);
      await meanwhile?.();
      if (repairedAt !== undefined) {
        current = repairedAt;
        await runDispatchCheck(beforeEachDispatch);
      }
      return answeredInCloud(LAW_REVISION);
    },
  });
};

export const proposalsOf = async (
  db: GatedTestDb,
  signalId: SafeId<"signal">,
) =>
  await db
    .select()
    .from(agentSkillProposals)
    .where(eq(agentSkillProposals.lawSignalId, signalId))
    .orderBy(asc(agentSkillProposals.id));

/** The day an organization's calls are counted on, and how many. */
export const callDayOf = async (db: GatedTestDb, { organizationId }: Fixture) =>
  (
    await db
      .select({
        day: agentSkillLawCallDays.day,
        startedCalls: agentSkillLawCallDays.startedCalls,
      })
      .from(agentSkillLawCallDays)
      .where(eq(agentSkillLawCallDays.organizationId, organizationId))
  ).at(0);

/** Model calls counted against the organization's day. */
export const startedCalls = async (db: GatedTestDb, fixture: Fixture) =>
  (await callDayOf(db, fixture))?.startedCalls ?? 0;

export const jobOf = async (db: GatedTestDb, signalId: SafeId<"signal">) =>
  (
    await db
      .select({
        attempts: agentSkillLawJobs.attempts,
        proposalId: agentSkillLawJobs.proposalId,
      })
      .from(agentSkillLawJobs)
      .where(eq(agentSkillLawJobs.signalId, signalId))
  ).at(0);

/** Stores a proposal for the signal as a writer other than its draft would. */
export const storeProposal = async (
  db: GatedTestDb,
  {
    fixture: { organizationId, skillId },
    signalId,
    createdAt,
  }: {
    fixture: Fixture;
    signalId: SafeId<"signal">;
    createdAt?: Date | undefined;
  },
) => {
  const [citation = panic("Missing citation")] = await db
    .select({
      revisionId: agentSkillCitations.revisionId,
      country: agentSkillCitations.country,
    })
    .from(agentSkillCitations)
    .where(eq(agentSkillCitations.skillId, skillId))
    .limit(1);
  await db.insert(agentSkillProposals).values({
    organizationId,
    skillId,
    baseRevisionId: citation.revisionId,
    body: "Stored earlier",
    status: "proposed",
    lawSignalId: signalId,
    lawCountry: citation.country,
    ...(createdAt === undefined ? {} : { createdAt }),
  });
};

/** Puts a finished draft's job back, as the watch first stored it. */
export const restoreJob = async (
  db: GatedTestDb,
  {
    fixture: { organizationId, skillId },
    signalId,
  }: { fixture: Fixture; signalId: SafeId<"signal"> },
) => {
  const [citation = panic("Missing citation")] = await db
    .select({ id: agentSkillCitations.id })
    .from(agentSkillCitations)
    .where(eq(agentSkillCitations.skillId, skillId))
    .limit(1);
  await db
    .insert(agentSkillLawJobs)
    .values({ organizationId, skillId, signalId, citationId: citation.id })
    .onConflictDoNothing({ target: agentSkillLawJobs.signalId });
};
