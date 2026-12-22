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

type SkillStateLabel = {
  /** When it came to stand so; unknown for a skill never published. */
  at: string | null;
  label: TranslationKey;
  /** The same in one word, where the row is short. */
  short: TranslationKey;
};

/** Where the copy on screen stands between the draft and what others use. */
export const skillStateLabel = ({
  changes,
  publication,
  updatedAt,
}: Pick<SkillDetail, "publication" | "updatedAt"> & {
  changes: SkillChanges | null;
}): SkillStateLabel => {
  switch (publication) {
    case "unpublished":
      return {
        at: null,
        label: "knowledge.agentSkills.publishing.notPublished",
        short: "knowledge.library.draft",
      };
    case "published":
      return changes === null
        ? {
            at: updatedAt,
            label: "knowledge.agentSkills.publishing.isPublished",
            short: "knowledge.agentSkills.publishing.isPublished",
          }
        : {
            at: changes.updatedAt,
            label: "knowledge.agentSkills.publishing.unpublishedChanges",
            short: "knowledge.library.draft",
          };
    default:
      publication satisfies never;
      return panic("Unhandled skill publication");
  }
};
