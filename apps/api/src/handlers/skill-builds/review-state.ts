import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import {
  SKILL_BUILD_ENTRY_FILE,
  SKILL_BUILD_LIMITS,
} from "@stll/api-contract/skill-build";

import { member, user } from "@/api/db/auth-schema";
import { agentSkillCitations, skillBuilds } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { skillEditAccess } from "@/api/lib/agent-skills/access";
import {
  anchorCitations,
  citationRows,
  publishedCitations,
  reviewBasis,
} from "@/api/lib/agent-skills/citation-review";
import {
  readSkillFolderFiles,
  requireReadableSkill,
  type SkillFolder,
} from "@/api/lib/agent-skills/skill-folder";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type Access = { userId: SafeId<"user">; memberRole: AuthorizedMemberRole };
export const reviewState = async (
  tx: Transaction,
  folder: SkillFolder,
  access: Access,
) =>
  Result.gen(async function* () {
    const { published: skill } = folder;
    yield* requireReadableSkill(skill, access.userId);
    const {
      organizationId,
      id: skillId,
      citationsCheckedBuildId: buildId,
    } = skill;
    if (
      !buildId ||
      !skill.citationsCheckedAt ||
      skill.publication !== "published"
    ) {
      return Result.ok(null);
    }
    const files = yield* Result.await(
      readSkillFolderFiles(tx, { skillId, state: "published" }),
    );
    const texts = [
      { path: SKILL_BUILD_ENTRY_FILE, content: skill.body },
      ...files,
    ];
    // Build checks belong to the author. A team reader can only reconstruct
    // matches on their own publication, never query a colleague's build.
    const [owned] = await tx
      .select({ checks: skillBuilds.checks })
      .from(skillBuilds)
      .where(
        and(
          eq(skillBuilds.organizationId, organizationId),
          eq(skillBuilds.userId, access.userId),
          eq(skillBuilds.id, buildId),
          eq(skillBuilds.skillId, skillId),
        ),
      )
      .limit(1);
    const basis = reviewBasis(
      buildId,
      skill.citationsCheckedAt,
      skill.citationsCheckedHash,
    );
    const stored = skill.citationReview;
    const current = skill.contentHash === skill.citationsCheckedHash;
    const review = stored?.basis === basis ? stored : null;
    const snapshot =
      owned && current
        ? publishedCitations(
            review,
            anchorCitations(owned.checks, texts, basis, access.userId),
          )
        : review;
    if (!snapshot) {
      return Result.ok(null);
    }
    const canCheck =
      owned !== undefined &&
      snapshot.reviewerId === access.userId &&
      skillEditAccess({ ...access, skill }) === "content";
    // An open item may have been located in a draft. Until it becomes
    // current, show only previously confirmed rows still in the publication.
    const rows = citationRows(snapshot, texts).filter(
      (row) => current || row.checkedAt !== null,
    );
    const passages = rows.flatMap((row) => (row.passage ? [row.passage] : []));
    const pins = passages.length
      ? await tx
          .select({
            passage: agentSkillCitations.passage,
            documentId: agentSkillCitations.documentId,
            anchor: agentSkillCitations.anchor,
            eli: agentSkillCitations.eli,
            country: agentSkillCitations.country,
            versionValidFrom: agentSkillCitations.appliedVersion,
          })
          .from(agentSkillCitations)
          .where(
            and(
              eq(agentSkillCitations.organizationId, organizationId),
              eq(agentSkillCitations.skillId, skillId),
              inArray(agentSkillCitations.passage, passages),
            ),
          )
          .limit(SKILL_BUILD_LIMITS.checks)
      : [];
    const sources = new Map(pins.map((pin) => [pin.passage, pin]));
    const [reviewer] = await tx
      .select({ name: user.name })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, snapshot.reviewerId),
        ),
      )
      .limit(1);
    const items = rows.map(({ passage, index, auditKey, ...row }) => ({
      ...row,
      source: passage ? (sources.get(passage) ?? null) : null,
    }));
    const checked = items.filter((item) => item.checkedAt !== null).length;
    return Result.ok({
      snapshot,
      rows,
      view: {
        items,
        files: texts
          .filter((file) => items.some((item) => item.path === file.path))
          .map(({ path, content }) => ({ path, content })),
        canCheck,
        reviewer: reviewer?.name ?? null,
        checked,
        stella: current ? snapshot.stella : 0,
        open:
          snapshot.unresolved +
          snapshot.anchors.length -
          checked +
          (current ? 0 : snapshot.stella),
        contentHash: skill.contentHash,
        copyVersion: folder.copyVersion,
      },
    });
  });
