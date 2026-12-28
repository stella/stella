import { panic } from "better-result";

import { skillFileChangeOf } from "@stll/api-contract";
import { SKILL_FILE_NAME } from "@stll/skills/format";

import type {
  SkillChanges,
  SkillDetail,
} from "@/components/skill-publishing/skill-publish.logic";

import type { SkillCopyWrite } from "./skill-text-owner";

type MovedCopy = Pick<
  SkillDetail,
  "body" | "copyVersion" | "draft" | "publication"
> & {
  resources: readonly { content: string; path: string }[];
};

type MovedFilesOptions = {
  /** Who moved them, and when. */
  editorId: string;
  movedAt: string;
  write: SkillCopyWrite;
};

type FileChanges = SkillChanges["files"];

// A skill without a draft has nothing unpublished.
const NO_CHANGES: FileChanges = [];

/** Where a file is published, as its draft entry or its absence tells. */
const publishedPathOf = (
  path: string,
  entry: FileChanges[number] | undefined,
): string | null => {
  if (entry === undefined) {
    return path;
  }
  switch (entry.change) {
    case "added":
      return null;
    case "renamed":
      return entry.publishedPath;
    case "changed":
    case "deleted":
      return path;
    default:
      entry.change satisfies never;
      return panic(`Unhandled change: ${String(entry.change)}`);
  }
};

/** What is unpublished after the move, until the next read says it in full. */
const movedChanges = (
  { draft }: Pick<MovedCopy, "draft">,
  { editorId, movedAt, write: { moves, rewritten } }: MovedFilesOptions,
): SkillChanges | null => {
  const before = draft === null ? NO_CHANGES : draft.files;
  const deleted = before.filter(({ change }) => change === "deleted");
  const kept = new Map(
    before
      .filter(({ change }) => change !== "deleted")
      .map((file) => [file.path, file]),
  );
  const formerPaths = new Map([...moves].map(([from, to]) => [to, from]));
  const written = new Set(
    rewritten
      .map(({ path }) => path)
      .filter((path) => path !== SKILL_FILE_NAME),
  );
  for (const path of new Set([...moves.values(), ...written])) {
    const from = formerPaths.get(path) ?? path;
    const entry = before.find(
      (file) => file.path === from && file.change !== "deleted",
    );
    const publishedPath = publishedPathOf(from, entry);
    const textChanged = written.has(path) || (entry?.textChanged ?? false);
    const change = skillFileChangeOf({
      content: textChanged,
      path,
      publishedPath,
    });
    // Another moved file may stand at the former path by now.
    if (kept.get(from) === entry) {
      kept.delete(from);
    }
    if (change !== null) {
      kept.set(path, {
        change,
        editorId,
        path,
        publishedPath: change === "renamed" ? publishedPath : null,
        textChanged,
        usedByBilling: entry?.usedByBilling ?? false,
      });
    }
  }
  const files = [...kept.values(), ...deleted];
  const instructionsChanged =
    (draft?.instructionsChanged ?? false) ||
    rewritten.some(({ path }) => path === SKILL_FILE_NAME);
  if (
    files.length === 0 &&
    !instructionsChanged &&
    (draft?.fields.length ?? 0) === 0
  ) {
    return null;
  }
  return {
    ...(draft ?? {
      conflict: false,
      editors: [],
      fields: [],
      scheduledChange: false,
      textEditorId: null,
    }),
    files,
    instructionsChanged,
    updatedAt: movedAt,
  };
};

/**
 * The skill as last read with a move of files in it, for the page and for
 * editors that open before the next read. One read from another copy stays as
 * it is: its other parts may be older than the one the move was made on.
 */
export const withMovedFiles = <TSkill extends MovedCopy>(
  skill: TSkill,
  options: MovedFilesOptions,
) => {
  const { copyVersion, expectedCopyVersion, moves, rewritten } = options.write;
  if (skill.copyVersion !== expectedCopyVersion) {
    return skill;
  }
  const texts = new Map(rewritten.map(({ content, path }) => [path, content]));
  return {
    ...skill,
    body: texts.get(SKILL_FILE_NAME) ?? skill.body,
    copyVersion,
    // A skill never published has nothing to differ from.
    draft:
      skill.publication === "published"
        ? movedChanges(skill, options)
        : skill.draft,
    resources: skill.resources.map((file) => {
      const path = moves.get(file.path) ?? file.path;
      return { ...file, content: texts.get(path) ?? file.content, path };
    }),
  };
};
