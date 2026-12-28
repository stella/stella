import type { agentSkills } from "@/api/db/schema";
import { canOpenPublishedSkillChat } from "@/api/lib/agent-skills/access";
import { skillIconOf } from "@/api/lib/agent-skills/fixed-skill-icon";
import {
  type CallerSkillTier,
  managesTeamSkills,
  mayWriteSkill,
} from "@/api/lib/agent-skills/skill-tier";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type CatalogueSkillHandleColumns = Pick<
  typeof agentSkills.$inferSelect,
  | "boundClientId"
  | "boundWorkspaceId"
  | "enabled"
  | "icon"
  | "id"
  | "invocation"
  | "origin"
  | "publication"
  | "scope"
  | "slug"
  | "userId"
>;
type CatalogueSkillHandleRow = CatalogueSkillHandleColumns & {
  tier: CallerSkillTier;
};

// The selected columns either supply handles or decide their eligibility and
// precedence. Classify against the full table so a schema addition forces a decision.
const UNPROJECTED_SKILL_HANDLE_COLUMNS = [
  // Tenant scope is already enforced by the catalogue query.
  "organizationId",
  // Display name comes from the curated catalogue entry.
  "name",
  // Display description comes from the curated catalogue entry.
  "description",
  // Release version is not needed to resolve installed handles.
  "version",
  // Licensing belongs to the catalogue entry, not the installed handle.
  "license",
  // Compatibility belongs to the catalogue entry, not the installed handle.
  "compatibility",
  // Tool configuration remains server-side and is not exposed through handles.
  "metadata",
  // Installation provenance does not affect handle eligibility.
  "sourceUrl",
  // Body integrity is checked when the skill is read or edited.
  "contentHash",
  // Counts the writes behind an edit's version, not eligibility.
  "copyWrites",
  // Skill content is not part of catalogue handles.
  "body",
  // Slash-command discovery owns command handles separately.
  "command",
  // Installation time does not affect handle eligibility.
  "createdAt",
  // Edit bookkeeping does not affect handle eligibility.
  "updatedAt",
  "updatedBy",
  "citationReview",
  "citationsCheckedBuildId",
  "citationsCheckedAt",
  "citationsCheckedHash",
] as const satisfies readonly (keyof typeof agentSkills.$inferSelect)[];

type MissingSkillHandleColumn = UnprojectedColumns<
  typeof agentSkills.$inferSelect,
  CatalogueSkillHandleColumns,
  (typeof UNPROJECTED_SKILL_HANDLE_COLUMNS)[number]
>;
type UnexpectedSkillHandleColumn = UnbackedProjectionKeys<
  typeof agentSkills.$inferSelect,
  CatalogueSkillHandleColumns,
  (typeof UNPROJECTED_SKILL_HANDLE_COLUMNS)[number]
>;

true satisfies MissingSkillHandleColumn extends never ? true : never;
true satisfies UnexpectedSkillHandleColumn extends never ? true : never;

export const ownSkillOf = (
  skill: Pick<CatalogueSkillHandleRow, "origin" | "publication">,
) =>
  skill.origin === "default" || skill.origin === "bundled"
    ? null
    : { published: skill.publication === "published" };

type ResolveCatalogueSkillHandleMapsArgs = {
  memberRole: AuthorizedMemberRole;
  rows: readonly CatalogueSkillHandleRow[];
  userId: SafeId<"user">;
};

export const resolveCatalogueSkillHandleMaps = ({
  memberRole,
  rows,
  userId,
}: ResolveCatalogueSkillHandleMapsArgs) => {
  const preferTeam = managesTeamSkills(memberRole, "delete");
  const visibleRowBySlug = selectCatalogueSkillRows({
    isCandidate: () => true,
    preferTeam,
    rows,
  });
  const installedSkillRowBySlug = selectCatalogueSkillRows({
    isCandidate: (skill) =>
      mayWriteSkill({ memberRole, skill, write: "delete" }),
    preferTeam,
    rows,
  });
  const editableSkillRowBySlug = selectCatalogueSkillRows({
    isCandidate: (skill) => mayWriteSkill({ memberRole, skill, write: "edit" }),
    preferTeam,
    rows,
  });
  const chatSkillRowBySlug = selectCatalogueSkillRows({
    isCandidate: (row) =>
      canOpenPublishedSkillChat({ memberRole, skill: row, userId }),
    preferTeam,
    rows,
  });

  return {
    chatSkillIdBySlug: mapSkillIdsBySlug(chatSkillRowBySlug),
    editableSkillIdBySlug: mapSkillIdsBySlug(editableSkillRowBySlug),
    enabledBySlug: mapSkillEnabledBySlug(visibleRowBySlug),
    displayBySlug: new Map(
      [...visibleRowBySlug].map(([slug, row]) => [
        slug,
        { ownSkill: ownSkillOf(row), skillIcon: skillIconOf(row) },
      ]),
    ),
    invocationBySlug: new Map(
      [...visibleRowBySlug].map(([slug, row]) => [slug, row.invocation]),
    ),
    installedSkillIdBySlug: mapSkillIdsBySlug(installedSkillRowBySlug),
  };
};

type SelectCatalogueSkillRowsArgs = {
  isCandidate: (row: CatalogueSkillHandleRow) => boolean;
  preferTeam: boolean;
  rows: readonly CatalogueSkillHandleRow[];
};

const selectCatalogueSkillRows = ({
  isCandidate,
  preferTeam,
  rows,
}: SelectCatalogueSkillRowsArgs) => {
  const selected = new Map<string, CatalogueSkillHandleRow>();
  for (const row of rows) {
    if (!isCandidate(row)) {
      continue;
    }

    const existing = selected.get(row.slug);
    if (
      !existing ||
      shouldPreferCatalogueSkillRow({ existing, preferTeam, row })
    ) {
      selected.set(row.slug, row);
    }
  }
  return selected;
};

const shouldPreferCatalogueSkillRow = ({
  existing,
  preferTeam,
  row,
}: {
  existing: CatalogueSkillHandleRow;
  preferTeam: boolean;
  row: CatalogueSkillHandleRow;
}) => {
  if (existing.scope === row.scope) {
    return false;
  }

  return preferTeam ? row.scope === "team" : row.scope === "private";
};

const mapSkillIdsBySlug = (
  rowsBySlug: ReadonlyMap<string, CatalogueSkillHandleRow>,
) => {
  const idsBySlug = new Map<string, SafeId<"agentSkill">>();
  for (const [slug, row] of rowsBySlug) {
    idsBySlug.set(slug, row.id);
  }
  return idsBySlug;
};

const mapSkillEnabledBySlug = (
  rowsBySlug: ReadonlyMap<string, CatalogueSkillHandleRow>,
) => {
  const enabledBySlug = new Map<string, boolean>();
  for (const [slug, row] of rowsBySlug) {
    enabledBySlug.set(slug, row.enabled);
  }
  return enabledBySlug;
};
