import { useState } from "react";

import { panic } from "better-result";

import { countChangedLines } from "@stll/skills/compare-text";

import type { ReviewColumns } from "@/components/skill-changes/review-rows";
import { SkillChangesReview } from "@/components/skill-changes/skill-changes-review";
import type {
  FileChange,
  ReviewedFile,
} from "@/components/skill-changes/skill-changes.logic";

type ProposedChange = {
  content: string | null;
  path: string;
  /** Where the file goes; null removes it. */
  to: string | null;
};

/** A file an instruction would change, with both its texts. */
export type ProposedFile = ReviewedFile & { after: string; before: string };

const changeOf = (
  { path, to }: ProposedChange,
  before: string | undefined,
): FileChange => {
  if (to === null) {
    return "deleted";
  }
  if (before === undefined) {
    return "added";
  }
  return to === path ? "changed" : "renamed";
};

export const proposedFiles = (
  changes: readonly ProposedChange[],
  stored: ReadonlyMap<string, string>,
): ProposedFile[] =>
  changes.map((change) => {
    const { content, path, to } = change;
    const published = stored.get(path);
    const before = published ?? "";
    const after = to === null ? "" : (content ?? before);
    const kind = changeOf(change, published);
    return {
      after,
      before,
      change: kind,
      content:
        kind === "renamed" && after === before
          ? { type: "moved" }
          : {
              type: "text",
              chars: before.length + after.length,
              changedLines: countChangedLines(before, after),
            },
      key: path,
      path: to ?? path,
      previousPath: kind === "renamed" ? path : null,
      version: "proposed",
    };
  });

type SkillFileChangesProps = {
  files: readonly ProposedFile[];
  reviewId: string;
};

/** What an instruction makes of a skill's files, before it is accepted. */
export const SkillFileChanges = ({
  files,
  reviewId,
}: SkillFileChangesProps) => {
  const [columns, setColumns] = useState<ReviewColumns>("one");
  return (
    <div className="flex h-[60dvh] overflow-hidden rounded-lg border">
      <SkillChangesReview
        columns={columns}
        files={files}
        onColumns={setColumns}
        source={{
          load: async ({ key }) =>
            await Promise.resolve(
              files.find((file) => file.key === key) ??
                panic("A file under review is one of the proposed ones"),
            ),
          comparisonKey: ({ key, version }) => [
            "skill-file-proposal",
            reviewId,
            key,
            version,
          ],
        }}
      />
    </div>
  );
};
