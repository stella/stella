import { panic } from "better-result";

import { SKILL_FILE_NAME } from "@stll/skills/format";

import type { ReviewedFile } from "@/components/skill-changes/skill-changes.logic";
import type { skillReviewOptions } from "@/lib/knowledge/queries";

export type SkillReview = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillReviewOptions>["queryFn"]>>
>;

export type SkillReviewChanges = NonNullable<SkillReview["changes"]>;

type ChangedFile = SkillReviewChanges["files"][number];

const contentOf = (file: ChangedFile): ReviewedFile["content"] => {
  if (!file.isText) {
    return { type: "other", after: file.after, before: file.before };
  }
  const moved =
    file.change === "renamed" &&
    file.changedLines !== null &&
    file.changedLines.additions + file.changedLines.deletions === 0;
  return moved
    ? { type: "moved" }
    : { type: "text", chars: file.chars, changedLines: file.changedLines };
};

/** The changed files in review order: the instructions, then the rest. */
export const reviewedSkillFiles = ({
  files,
  instructions,
}: Pick<SkillReviewChanges, "files" | "instructions">): ReviewedFile[] => [
  ...(instructions === null
    ? []
    : [
        {
          change: "changed" as const,
          content: {
            type: "text" as const,
            chars: instructions.before.length + instructions.after.length,
            changedLines: instructions.changedLines,
          },
          key: SKILL_FILE_NAME,
          path: SKILL_FILE_NAME,
          previousPath: null,
          version: instructions.version,
        },
      ]),
  ...files.map((file) => ({
    change: file.change,
    content: contentOf(file),
    key: file.id,
    path: file.path,
    previousPath: file.publishedPath,
    version: file.version,
  })),
];

/** Stands for the skill's details among the things under review. */
const DETAILS_KEY = "details";

/** What a person has in front of them, to tell what changed since. */
export type SeenReview = ReadonlyMap<string, { path: string; version: string }>;

export const seenReview = (
  changes: Pick<SkillReviewChanges, "details" | "files" | "instructions">,
): SeenReview =>
  new Map([
    [DETAILS_KEY, { path: DETAILS_KEY, version: changes.details.version }],
    ...reviewedSkillFiles(changes).map(
      ({ key, path, version }) => [key, { path, version }] as const,
    ),
  ]);

export type NewChanges = { details: boolean; paths: string[] };

/** What differs from what the person has seen; null when nothing does. */
export const changedSinceSeen = (
  seen: SeenReview,
  now: SeenReview,
): NewChanges | null => {
  const changes: NewChanges = { details: false, paths: [] };
  for (const key of new Set([...seen.keys(), ...now.keys()])) {
    const before = seen.get(key);
    const after = now.get(key);
    if (before?.version === after?.version) {
      continue;
    }
    if (key === DETAILS_KEY) {
      changes.details = true;
    } else {
      const { path } = after ?? before ?? panic("A seen file has a side");
      changes.paths.push(path);
    }
  }
  return changes.details || changes.paths.length > 0 ? changes : null;
};
