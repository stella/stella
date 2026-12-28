import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { CheckIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { TruncatedText } from "@stll/ui/truncated-text";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { FileTree, type FileTreeNode } from "@/components/file-tree/file-tree";
import { SkillFileChangeBadge } from "@/components/skill-publishing/skill-change-row";
import { useFormattingLocale } from "@/i18n/formatting-context";

import { ChangedLinesCount } from "./changed-lines-count";
import type { ReviewedFile } from "./skill-changes.logic";
import { SkillFileIcon } from "./skill-file-icon";
import { skillFileNodes } from "./skill-file-nodes";

type ChangedFilesTreeProps = {
  activeKey: string | null;
  files: readonly ReviewedFile[];
  isViewed: (file: ReviewedFile) => boolean;
  onSelect: (key: string) => void;
};

const folderPaths = (nodes: readonly FileTreeNode[]): string[] =>
  nodes.flatMap(({ children, id }) =>
    children === undefined ? [] : [id, ...folderPaths(children)],
  );

/** The files under review in their folders, with what happened to each. */
export const ChangedFilesTree = ({
  activeKey,
  files,
  isViewed,
  onSelect,
}: ChangedFilesTreeProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const [filter, setFilter] = useState("");
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const field = useRef<HTMLInputElement>(null);
  const searching = filter.trim() !== "";
  const shown = filterBySearchQuery({
    fields: ({ path, previousPath }) =>
      previousPath === null ? [path] : [path, previousPath],
    items: files,
    query: filter,
  });
  const inFolders = skillFileNodes(
    shown.map(({ key, path }) => ({ id: key, path })),
    [],
    locale,
  );
  // As in the review itself, the instructions come before their files.
  const nodes = [
    ...inFolders.filter(({ name }) => name === SKILL_FILE_NAME),
    ...inFolders.filter(({ name }) => name !== SKILL_FILE_NAME),
  ];
  const byKey = new Map(files.map((file) => [file.key, file]));
  // A search shows what it found, also in folders closed before.
  const expanded = new Set(
    folderPaths(nodes).filter((id) => searching || !closed.has(id)),
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      <SearchField
        aria-label={t("knowledge.agentSkills.review.filterFiles")}
        clearLabel={t("common.reset")}
        onValueChange={setFilter}
        placeholder={t("knowledge.agentSkills.review.filterFiles")}
        ref={field}
        value={filter}
      />
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        {shown.length === 0 && (
          <CollectionEmpty
            elsewhere={null}
            filters={null}
            layout="inline"
            // Unreachable: a review without a changed file has no tree.
            noRecords={t("common.noResults")}
            search={{
              field,
              onClear: () => setFilter(""),
              query: toSearchQuery(filter),
            }}
          />
        )}
        <FileTree
          expandedIds={expanded}
          interaction={{ type: "open" }}
          nodes={nodes}
          onSelect={({ id }) => onSelect(id)}
          onToggle={(id) =>
            setClosed((previous) => {
              const next = new Set(previous);
              if (!next.delete(id)) {
                next.add(id);
              }
              return next;
            })
          }
          renderIcon={({ kind, name }) =>
            kind === "file" ? <SkillFileIcon fileName={name} /> : undefined
          }
          renderName={({ id, kind, name }) => {
            const file = kind === "file" ? byKey.get(id) : undefined;
            return (
              <>
                <TruncatedText className="min-w-0 flex-1 whitespace-pre">
                  {name}
                </TruncatedText>
                {file !== undefined && (
                  <ChangedFileMarks file={file} viewed={isViewed(file)} />
                )}
              </>
            );
          }}
          selectedId={activeKey}
        />
      </ScrollArea>
    </div>
  );
};

type ChangedFileMarksProps = { file: ReviewedFile; viewed: boolean };

const ChangedFileMarks = ({
  file: { change, content },
  viewed,
}: ChangedFileMarksProps) => {
  const t = useTranslations();
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {content.type === "text" && content.changedLines !== null && (
        // A phone keeps the room for the name.
        <span className="hidden sm:contents">
          <ChangedLinesCount {...content.changedLines} />
        </span>
      )}
      <SkillFileChangeBadge change={change} />
      {viewed && (
        <CheckIcon
          aria-label={t("knowledge.agentSkills.review.viewed")}
          className="text-muted-foreground size-3.5"
          role="img"
        />
      )}
    </span>
  );
};
