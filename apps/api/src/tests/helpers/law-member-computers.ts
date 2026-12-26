import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

import { member, user } from "@/api/db/auth-schema";
import {
  agentSkillLawMemberSettings,
  desktopRunners,
  featureEnrolments,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import {
  agreeToLawSuggestions,
  declineLawSuggestions,
  readLawComputer,
  stopLawSuggestionsToday,
  wakeWaitingLawDrafts,
} from "@/api/lib/agent-skills/law-member-computers";
import type { GenerateOnComputer } from "@/api/lib/agent-skills/law-proposal-draft";
import type { ReadLawComputer } from "@/api/lib/agent-skills/law-suggestion-computer";
import { readComputerAccessIn } from "@/api/lib/ai-execution/desktop-ai-actions";
import type { SafeId } from "@/api/lib/branded-types";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  COMPUTER_HARNESS_VERSION,
  connectCompletionComputer,
} from "@/api/tests/helpers/completion-computer";
import { LAW_REVISION } from "@/api/tests/helpers/law-suggestions";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type UserId = SafeId<"user">;
type FixtureRole = "owner" | "admin" | "member";

/** What the member's computer does with the runs it is asked for. */
export type LawComputerAnswer = {
  object?: unknown;
  /** What happens between the run's start and its answer. */
  meanwhile?: ((userId: UserId) => Promise<void>) | undefined;
  /** What happens after the computer is held and before it names the run. */
  beforeTaken?: () => Promise<void>;
  /** The run ends without an answer. */
  fails?: boolean;
  /** The call for this member is refused before a run begins. */
  refused?: (userId: UserId) => "soon" | "tomorrow" | null;
};

/**
 * The members of one organization and their computers. The consent, the runs
 * and the waiting drafts are the stored ones; only the agent program is
 * played, by `asked` below.
 */
export const lawMembersOf = (
  db: GatedTestDb,
  organizationId: SafeId<"organization">,
) => {
  const added: UserId[] = [];
  const asked: UserId[] = [];
  const idOf = (userId: UserId) => ({ organizationId, userId });
  const asMember = (userId: UserId) =>
    createScopedDb(markRlsDatabase(db), [], organizationId, userId);
  const recordAuditEvent = auditRecorderDouble();
  const read = async (userId: UserId, now: Date) =>
    await asMember(userId)(
      async (tx) => await readLawComputer(tx, idOf(userId), now),
    );
  const connected = async (userId: UserId) =>
    (
      await db
        .select({ desktopId: desktopRunners.desktopId })
        .from(desktopRunners)
        .where(
          and(
            eq(desktopRunners.organizationId, organizationId),
            eq(desktopRunners.userId, userId),
            eq(desktopRunners.connection, "connected"),
          ),
        )
        .limit(1)
    ).at(0);
  /** The member's own "Agents on your computer" switch. */
  const setAgents = async (userId: UserId, agents: "on" | "off") => {
    const enrolment = { ...idOf(userId), featureId: DESKTOP_RUNNER_FEATURE_ID };
    if (agents === "on") {
      await db
        .insert(featureEnrolments)
        .values(enrolment)
        .onConflictDoNothing();
      return;
    }
    await db
      .delete(featureEnrolments)
      .where(
        and(
          eq(featureEnrolments.organizationId, organizationId),
          eq(featureEnrolments.userId, userId),
          eq(featureEnrolments.featureId, DESKTOP_RUNNER_FEATURE_ID),
        ),
      );
  };
  const readSide: ReadLawComputer = async ({ userId }) => {
    const access = await asMember(userId)(
      async (tx) => await readComputerAccessIn(tx, idOf(userId)),
    );
    if (access !== "allowed") {
      return { type: "gap", gap: { type: access } };
    }
    return (await connected(userId)) === undefined
      ? { type: "gap", gap: { type: "not_connected" } }
      : {
          type: "computer",
          computer: {
            desktopId: "fixture-computer",
            harness: {
              id: "claude-code",
              state: "ready",
              version: COMPUTER_HARNESS_VERSION,
              capabilities: ["completion"],
              approvalModes: ["ask"],
              models: [],
            },
            model: "sonnet",
          },
        };
  };
  return {
    setAgents,
    /** The members asked for a run, in order. */
    asked,
    /** Adds a member of the organization, an administrator unless said. */
    add: async (role: FixtureRole = "admin") => {
      const userId = mintAuthProviderId<"user">();
      added.push(userId);
      await db.insert(user).values({
        id: userId,
        name: "Fixture colleague",
        email: `${userId}@example.test`,
        emailVerified: true,
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId,
        role,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      });
      return userId;
    },
    leave: async (userId: UserId) => {
      await db
        .delete(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, userId),
          ),
        );
    },
    setRole: async (userId: UserId, role: FixtureRole) => {
      await db
        .update(member)
        .set({ role })
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, userId),
          ),
        );
    },
    /** The computer connects, as its report tells the drafts that wait. */
    connect: async (userId: UserId, now: Date) => {
      if ((await connected(userId)) === undefined) {
        // A computer connects only while its member has agents on.
        await setAgents(userId, "on");
        await connectCompletionComputer(
          { db: asTestRaw<TestDatabase>(db), now: () => now.getTime() },
          idOf(userId),
        );
      }
      await wakeWaitingLawDrafts(db, idOf(userId), now);
    },
    disconnect: async (userId: UserId) => {
      await db
        .delete(desktopRunners)
        .where(
          and(
            eq(desktopRunners.organizationId, organizationId),
            eq(desktopRunners.userId, userId),
          ),
        );
    },
    read,
    agree: async (userId: UserId, now: Date) => {
      const { revision } = await read(userId, now);
      const agreed = await asMember(userId)(
        async (tx) =>
          await agreeToLawSuggestions(tx, {
            member: idOf(userId),
            revision,
            now,
            recordAuditEvent,
          }),
      );
      await wakeWaitingLawDrafts(db, idOf(userId), now);
      return agreed;
    },
    decline: async (userId: UserId, now: Date) =>
      await asMember(userId)(
        async (tx) =>
          await declineLawSuggestions(tx, {
            member: idOf(userId),
            now,
            recordAuditEvent,
          }),
      ),
    stop: async (userId: UserId, now: Date) =>
      await asMember(userId)(
        async (tx) =>
          await stopLawSuggestionsToday(tx, {
            member: idOf(userId),
            now,
            recordAuditEvent,
          }),
      ),
    storedAnswers: async () =>
      await db
        .select()
        .from(agentSkillLawMemberSettings)
        .where(eq(agentSkillLawMemberSettings.organizationId, organizationId)),
    /** What a draft asks the members' computers with. */
    computers: ({
      object = LAW_REVISION,
      meanwhile,
      fails = false,
      beforeTaken,
      refused = () => null,
    }: LawComputerAnswer = {}): {
      readComputer: ReadLawComputer;
      generateOnComputer: GenerateOnComputer;
    } => ({
      readComputer: readSide,
      generateOnComputer: async ({ userId, beforeEachDispatch }, runTaken) => {
        const askAgain = refused(userId);
        if (askAgain !== null) {
          return Result.err({ gap: { type: "failed" }, askAgain });
        }
        if ((await beforeEachDispatch()).isErr()) {
          return Result.err({
            gap: { type: "stopped_by_member" },
            askAgain: "soon",
          });
        }
        asked.push(userId);
        await beforeTaken?.();
        const runId = Bun.randomUUIDv7();
        const gap = await runTaken(runId);
        if (gap !== null) {
          return Result.err({ gap, askAgain: "soon" });
        }
        await meanwhile?.(userId);
        return fails
          ? Result.err({ gap: { type: "failed" }, askAgain: "soon" })
          : Result.ok({
              object,
              execution: {
                target: "desktop",
                actionKind: "skills.suggest-law-change",
                harness: "claude-code",
                model: "sonnet",
                desktopId: "fixture-computer",
                runId,
              },
            });
      },
    }),
    cleanup: async () => {
      if (added.length > 0) {
        await db.delete(user).where(inArray(user.id, added));
      }
    },
  };
};

export type LawMembers = ReturnType<typeof lawMembersOf>;
