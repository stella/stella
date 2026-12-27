import type { skillBuilds } from "@/api/db/schema";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type SkillBuildRow = typeof skillBuilds.$inferSelect;

const UNPROJECTED_SKILL_BUILD_COLUMNS = [
  // A build is read only by its author in their active organization, both
  // known to the client from its session.
  "organizationId",
  "userId",
  // Carried to the skill when a checked build is first saved.
  "checkBasis",
  "checkedAt",
] as const satisfies readonly (keyof SkillBuildRow)[];

export const toSkillBuildResponse = (build: SkillBuildRow) => ({
  id: build.id,
  threadId: build.threadId,
  skillId: build.skillId,
  mode: build.mode,
  country: build.country,
  language: build.language,
  bookUse: build.bookUse,
  sources: build.sources,
  folders: build.folders,
  checks: build.checks,
  createdAt: build.createdAt.toISOString(),
  updatedAt: build.updatedAt.toISOString(),
});

export type SkillBuildResponse = ReturnType<typeof toSkillBuildResponse>;

type MissingProjectedSkillBuildColumn = UnprojectedColumns<
  SkillBuildRow,
  SkillBuildResponse,
  (typeof UNPROJECTED_SKILL_BUILD_COLUMNS)[number]
>;
type UnexpectedProjectedSkillBuildColumn = UnbackedProjectionKeys<
  SkillBuildRow,
  SkillBuildResponse,
  (typeof UNPROJECTED_SKILL_BUILD_COLUMNS)[number]
>;

true satisfies MissingProjectedSkillBuildColumn extends never ? true : never;
true satisfies UnexpectedProjectedSkillBuildColumn extends never ? true : never;
