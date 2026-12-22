import { panic } from "better-result";

import type { SkillState } from "@stll/api-contract";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";

import type { SkillEditAccess } from "@/components/inspector/skill-history/skill-history.logic";
import type { TranslationKey } from "@/i18n/types";
import type { skillDetailOptions } from "@/lib/knowledge/queries";

export type SkillDetail = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillDetailOptions>["queryFn"]>>
>;

export type SkillChanges = NonNullable<SkillDetail["draft"]>;

type FileChange = SkillChanges["files"][number];

export const SKILL_FILE_CHANGE_LABEL = {
  added: "chat.modelSelector.newModel",
  changed: "common.edited",
  deleted: "folio.deleted",
  renamed: "knowledge.agentSkills.publishing.fileRenamed",
} as const satisfies Record<FileChange["change"], TranslationKey>;

export const SKILL_FILE_CHANGE_TONE = {
  added: "success",
  changed: "neutral",
  deleted: "destructive",
  renamed: "neutral",
} as const satisfies Record<FileChange["change"], ReviewStatusTone>;

export const SKILL_FIELD_LABEL = {
  command: "knowledge.skills.commandLabel",
  compatibility: "knowledge.agentSkills.publishing.compatibility",
  description: "common.description",
  invocation: "common.whenToUse",
  license: "onboarding.catalogueDetailLicense",
  metadata: "common.metadata",
  name: "common.name",
  version: "common.version",
} as const satisfies Record<SkillChanges["fields"][number], TranslationKey>;

type SkillField = SkillChanges["fields"][number];

/** A detail short enough to review by its old and new wording. */
type ComparedField = Extract<SkillField, "command" | "description" | "name">;

type SkillFieldChange = {
  baseline: string;
  field: ComparedField;
  text: string;
};

type SkillFieldChangesOptions = {
  changes: Pick<SkillChanges, "fields">;
  draft: Pick<SkillDetail, ComparedField>;
  published: Pick<SkillDetail, ComparedField>;
};

/** Changed details with their wording, and the rest by name only. */
export const skillFieldChanges = ({
  changes,
  draft,
  published,
}: SkillFieldChangesOptions) => {
  const compared: SkillFieldChange[] = [];
  const named: SkillField[] = [];
  for (const field of changes.fields) {
    switch (field) {
      case "command":
      case "description":
      case "name":
        compared.push({
          baseline: published[field] ?? "",
          field,
          text: draft[field] ?? "",
        });
        break;
      case "compatibility":
      case "invocation":
      case "license":
      case "metadata":
      case "version":
        named.push(field);
        break;
      default:
        field satisfies never;
        panic("Unhandled skill field");
    }
  }
  return { compared, named };
};

type ComparedSkill = {
  resources: readonly {
    content: string;
    originalMediaType?: string | undefined;
    path: string;
  }[];
};

type FileComparisonOptions = {
  draft: ComparedSkill;
  file: FileChange;
  published: ComparedSkill;
};

/**
 * Both texts of a changed file, or null when there is nothing to compare: it
 * only moved, or it is kept as the original bytes of another format.
 */
export const skillFileComparison = ({
  draft,
  file,
  published,
}: FileComparisonOptions): { baseline: string; text: string } | null => {
  const before = published.resources.find(
    ({ path }) => path === (file.publishedPath ?? file.path),
  );
  const after =
    file.change === "deleted"
      ? undefined
      : draft.resources.find(({ path }) => path === file.path);
  if (
    before?.originalMediaType !== undefined ||
    after?.originalMediaType !== undefined ||
    (file.change === "renamed" && !file.textChanged)
  ) {
    return null;
  }
  return {
    baseline: file.change === "added" ? "" : (before?.content ?? ""),
    text: after?.content ?? "",
  };
};

/** Files with changes in the copy on screen. */
export const shownFileChanges = (
  changes: SkillChanges | null,
  shown: SkillState,
): SkillChanges["files"] =>
  changes === null || shown === "published" ? [] : changes.files;

/** Publishing a new skill is what switches it on; only then is it a switch. */
export const canSwitchSkillOn = (
  access: SkillEditAccess,
  detail: Pick<SkillDetail, "publication"> | undefined,
): boolean => access !== "none" && detail?.publication === "published";
