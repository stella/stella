import { Result } from "better-result";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { SIGNAL_KIND, SIGNAL_STATUS } from "@stll/api-contract/signals";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  agentSkillCitations as citations,
  agentSkillProposals as proposals,
  agentSkills,
  signals,
} from "@/api/db/schema";
import type { ClientMessage } from "@/api/handlers/chat/message-page";
import type { SkillLawNotice } from "@/api/handlers/chat/persisted-chat-types";
import { normalizeProvisionWording } from "@/api/handlers/legislation/provision-wording-change";
import { canManageSkill } from "@/api/lib/agent-skills/access";
import {
  lawChangeDedupeKey,
  provisionKey,
} from "@/api/lib/agent-skills/law-change-key";
import type { SafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type Reader = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
};

export type TurnLawNoticeOptions = Reader & {
  skillIds: readonly SafeId<"agentSkill">[];
};
type Selection =
  TurnLawNoticeOptions | (Reader & { signalIds: SafeId<"signal">[] });

// A citation exists only for the active body. A signal can outlive that
// citation, even when a coalesced edit kept the same revision id.
export const loadSkillLawNotices = async (
  options: Selection,
): Promise<SkillLawNotice[]> => {
  const { scopedDb, organizationId, memberRole } = options;
  const ids = "skillIds" in options ? options.skillIds : options.signalIds;
  if (!ids.length) {
    return [];
  }
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .selectDistinct({
          signalId: signals.id,
          dedupeKey: signals.dedupeKey,
          createdAt: signals.createdAt,
          evidence: signals.evidence,
          skillId: citations.skillId,
          country: citations.country,
          eli: citations.eli,
          anchor: citations.anchor,
          appliedVersion: citations.appliedVersion,
          snapshotText: citations.snapshotText,
          snapshotHash: citations.snapshotHash,
          proposalId: proposals.id,
          canReview: sql<boolean>`${canManageSkill({ type: "query", memberRole, spends: "update" })}`,
        })
        .from(citations)
        .innerJoin(
          agentSkills,
          and(
            eq(agentSkills.organizationId, citations.organizationId),
            eq(agentSkills.id, citations.skillId),
          ),
        )
        .innerJoin(
          signals,
          and(
            eq(signals.organizationId, citations.organizationId),
            eq(signals.kind, SIGNAL_KIND.LAW_CHANGE),
            sql`${signals.evidence}->>'skillId' = ${citations.skillId}::text`,
          ),
        )
        .leftJoin(
          proposals,
          and(
            eq(proposals.organizationId, citations.organizationId),
            eq(proposals.skillId, citations.skillId),
            eq(proposals.lawSignalId, signals.id),
          ),
        )
        .where(
          and(
            eq(citations.organizationId, organizationId),
            "skillIds" in options
              ? inArray(citations.skillId, [...options.skillIds])
              : inArray(signals.id, options.signalIds),
            or(
              and(
                isNull(proposals.id),
                inArray(signals.status, [
                  SIGNAL_STATUS.NEW,
                  SIGNAL_STATUS.SNOOZED,
                ]),
              ),
              and(
                inArray(proposals.status, ["proposed", "scheduled"]),
                eq(proposals.baseRevisionId, citations.revisionId),
              ),
            ),
          ),
        ),
  );
  const latest = new Map<string, { createdAt: Date; notice: SkillLawNotice }>();
  for (const row of rows) {
    const { evidence, signalId, skillId, proposalId } = row;
    if (
      evidence.kind !== SIGNAL_KIND.LAW_CHANGE ||
      lawChangeDedupeKey(row, evidence.versionKey) !== row.dedupeKey
    ) {
      continue;
    }
    if (
      evidence.inForce !== null
        ? row.appliedVersion === null || row.appliedVersion >= evidence.inForce
        : row.snapshotText === null ||
          row.snapshotHash === evidence.versionKey ||
          normalizeProvisionWording(row.snapshotText) !==
            normalizeProvisionWording(evidence.previously)
    ) {
      continue;
    }
    // A publisher may correct one consolidation in place. Show only its
    // latest observation for this anchor and effective date.
    // A page can include different observations from separate answers.
    const key =
      "skillIds" in options
        ? JSON.stringify([provisionKey(row), evidence.inForce])
        : signalId;
    const previous = latest.get(key);
    if (previous && previous.createdAt >= row.createdAt) {
      continue;
    }
    latest.set(key, {
      createdAt: row.createdAt,
      notice: {
        signalId,
        provision: evidence.provision,
        inForce: evidence.inForce,
        review:
          row.canReview && proposalId !== null ? { skillId, proposalId } : null,
      },
    });
  }
  return [...latest.values()]
    .toSorted(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.notice.signalId < b.notice.signalId ? -1 : 1),
    )
    .map((row) => row.notice);
};

// Refresh only observations made during the original answer. Never attach a
// later amendment to an older answer or reuse the sender's review permission.
export const refreshSkillLawNotices = async (
  reader: Reader,
  messages: ClientMessage[],
): Promise<ClientMessage[]> => {
  const signalIds = new Set(
    messages.flatMap((message) =>
      message.metadata?.skillLawNotices
        ? message.metadata.skillLawNotices.map((n) => n.signalId)
        : [],
    ),
  );
  if (!signalIds.size) {
    return messages;
  }
  const current = await Result.tryPromise(
    async () =>
      await loadSkillLawNotices({
        ...reader,
        signalIds: [...signalIds],
      }),
  );
  if (current.isErr()) {
    logger.warn("chat.skill_law_notices_unavailable", {
      count: signalIds.size,
    });
    return messages.map((message) =>
      message.metadata?.skillLawNotices
        ? {
            ...message,
            metadata: {
              ...message.metadata,
              skillLawNotices: message.metadata.skillLawNotices.map((n) => ({
                ...n,
                review: null,
              })),
            },
          }
        : message,
    );
  }
  const byId = new Map(current.value.map((n) => [n.signalId, n]));
  return messages.map((message) => {
    const previous = message.metadata?.skillLawNotices;
    if (!previous) {
      return message;
    }
    const notices = previous
      .map((n) => byId.get(n.signalId))
      .filter((n) => n !== undefined);
    return {
      ...message,
      metadata: {
        ...message.metadata,
        skillLawNotices: notices.length ? notices : undefined,
      },
    };
  });
};
