import { SKILL_FILE_NAME } from "@stll/skills/format";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";

import type { FileTreeNode } from "@/components/file-tree/file-tree";
import { skillFileNodes } from "@/components/skill-changes/skill-file-nodes";
import type { SkillChanges } from "@/components/skill-publishing/skill-publish.logic";

export type SwitcherFile = {
  change: SkillChanges["files"][number]["change"] | undefined;
  /** The folder's path, empty for a file outside any folder. */
  folder: string;
  name: string;
  path: string;
};

const switcherFile = (
  path: string,
  change: SwitcherFile["change"],
): SwitcherFile => {
  const slash = path.lastIndexOf("/");
  return {
    change,
    folder: slash === -1 ? "" : path.slice(0, slash),
    name: path.slice(slash + 1),
    path,
  };
};

const filePaths = (nodes: readonly FileTreeNode[]): string[] =>
  nodes.flatMap(({ children, id }) =>
    children === undefined ? [id] : filePaths(children),
  );

type SkillSwitcherFilesInput = {
  /** What the copy on screen changed; none while the published one shows. */
  changes: Pick<SkillChanges, "files" | "instructionsChanged"> | null;
  locale: string;
  resources: readonly { path: string }[];
};

/**
 * Everything a skill consists of, in the order its page lists it: the
 * instructions, the files as their tree shows them, and what the draft
 * deleted.
 */
export const skillSwitcherFiles = ({
  changes,
  locale,
  resources,
}: SkillSwitcherFilesInput): SwitcherFile[] => {
  const changed = new Map<string, SwitcherFile["change"]>();
  const deleted: SwitcherFile[] = [];
  for (const { change, path } of changes?.files ?? []) {
    if (change === "deleted") {
      deleted.push(switcherFile(path, change));
    } else {
      changed.set(path, change);
    }
  }
  const nodes = skillFileNodes(
    resources.map(({ path }) => ({ id: path, path })),
    [],
    locale,
  );
  return [
    switcherFile(
      SKILL_FILE_NAME,
      changes?.instructionsChanged === true ? "changed" : undefined,
    ),
    ...filePaths(nodes).map((path) => switcherFile(path, changed.get(path))),
    ...deleted,
  ];
};

/** The files a search leaves, whatever diacritics it was typed with. */
export const matchingSkillFiles = (
  files: readonly SwitcherFile[],
  query: string,
): SwitcherFile[] =>
  filterBySearchQuery({
    fields: ({ path }) => [path],
    items: files,
    query,
  });
