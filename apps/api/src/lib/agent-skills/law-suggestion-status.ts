import { Result } from "better-result";
import { and, desc, eq, isNotNull, isNull, min, sql } from "drizzle-orm";

import type { AIRanOn } from "@stll/api-contract/ai-execution";

import { rootDb } from "@/api/db/root";
import { toSafeDbError } from "@/api/db/safe-db";
import { agentSkillLawJobs, aiExecutionRecords } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { readAgreedMembers } from "@/api/lib/agent-skills/law-member-computers";
import { beingWritten } from "@/api/lib/agent-skills/law-suggestions";
import type { SafeId } from "@/api/lib/branded-types";

/** What a member's screen says of an organization's law suggestions. */

/** What writes an organization's suggestions now. */
export type LawSuggestionWriter = "own_key" | "member_computers" | "nothing";

/**
 * Whether a colleague's computer may write them. A member reads their own
 * answer alone, so this one asks beside row security and returns no member.
 */
export const readWriterWithoutKey = async (
  organizationId: SafeId<"organization">,
  now: Date,
) =>
  await Result.tryPromise({
    try: async (): Promise<LawSuggestionWriter> =>
      (await readAgreedMembers(rootDb, organizationId, now)).type === "none"
        ? "nothing"
        : "member_computers",
    catch: toSafeDbError,
  });

type LawDraftWaitOptions = {
  organizationId: SafeId<"organization">;
  of: { signalId: SafeId<"signal"> } | { skillId: SafeId<"agentSkill"> };
  now: Date;
};

/**
 * Until when the draft of a law change, or the first of a skill's, waits for a
 * member's computer; null when none does. The caller has shown that the reader
 * may see the signal, or edit the skill: requests have no access to the
 * drafts' own table.
 */
export const readLawDraftWait = async ({
  organizationId,
  of,
  now,
}: LawDraftWaitOptions) =>
  await Result.tryPromise({
    try: async () => {
      const [waiting] = await rootDb
        .select({ until: min(agentSkillLawJobs.waitsUntil) })
        .from(agentSkillLawJobs)
        .where(
          and(
            "skillId" in of
              ? eq(agentSkillLawJobs.skillId, of.skillId)
              : eq(agentSkillLawJobs.signalId, of.signalId),
            eq(agentSkillLawJobs.organizationId, organizationId),
            isNull(agentSkillLawJobs.proposalId),
            isNotNull(agentSkillLawJobs.waitsUntil),
            // One being written now waits for nothing; NOT alone says nothing of
            // the rows without a call.
            sql`(${beingWritten(now)}) IS NOT TRUE`,
          ),
        );
      return waiting?.until ?? null;
    },
    catch: toSafeDbError,
  });

/** Where a law suggestion was written, and why in the cloud. */
export type LawSuggestionWrittenOn =
  | Extract<AIRanOn, { target: "desktop" }>
  | {
      target: "cloud";
      /** No member's computer could be asked, or none answered. */
      reason: "no_member_agreed" | "no_computer_answered";
    };

/** Null for a proposal stored before its place was recorded. */
export const readLawSuggestionWrittenOn = async (
  tx: Transaction,
  {
    organizationId,
    proposalId,
  }: {
    organizationId: SafeId<"organization">;
    proposalId: SafeId<"agentSkillProposal">;
  },
): Promise<LawSuggestionWrittenOn | null> => {
  const [record] = await tx
    .select({
      harness: aiExecutionRecords.harness,
      fallbackReason: aiExecutionRecords.fallbackReason,
    })
    .from(aiExecutionRecords)
    .where(
      and(
        eq(aiExecutionRecords.organizationId, organizationId),
        eq(aiExecutionRecords.agentSkillProposalId, proposalId),
      ),
    )
    .orderBy(desc(aiExecutionRecords.createdAt))
    .limit(1);
  if (record === undefined) {
    return null;
  }
  if (record.harness !== null) {
    return { target: "desktop", harness: record.harness };
  }
  return {
    target: "cloud",
    reason:
      record.fallbackReason === "no_acting_member"
        ? "no_member_agreed"
        : "no_computer_answered",
  };
};
