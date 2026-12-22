import { type ReactNode, useRef, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  type SkillBuildFolderEntry,
  type SkillBuildRelocation,
  skillBuildRelocationProblem,
} from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { EntityActions } from "@stll/ui/entity-actions";
import { FileTextIcon, PencilIcon } from "@stll/ui/icons";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { FileTree, type FileTreeNode } from "@/components/file-tree/file-tree";
import { useMessageLocale } from "@/i18n/message-locale";
import { detached } from "@/lib/detached";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import {
  countFiles,
  movedPath,
  renamedPath,
  SKILL_ENTRY_FILE,
  skillFileNodes,
} from "@/routes/knowledge/-member/skill-build/skill-build.logic";

/** What a click on a file does, and whether the tree can be rearranged. */
type SkillFilesUse =
  | {
      /** Folders proposed in the chat; nothing is written yet. */
      type: "proposal";
      /** Resolves to whether the new path was stored. */
      onRelocate: (relocation: SkillBuildRelocation) => Promise<boolean>;
    }
  | { type: "saved"; onOpen: () => void };

type SkillBuildFilesProps = {
  /** What each path is for, from the proposal. */
  notes: ReadonlyMap<string, string>;
  paths: readonly Pick<SkillBuildFolderEntry, "path" | "type">[];
  use: SkillFilesUse;
};

/** The skill's files, each with the one line on what it is for. */
export const SkillBuildFiles = ({
  notes,
  paths,
  use,
}: SkillBuildFilesProps) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const tSkills = useTranslations("knowledge.agentSkills");
  const locale = useMessageLocale();
  const nodes = skillFileNodes(paths, locale);
  // Top-level folders start open and the ones in them closed; only what the
  // author turned is kept, so folders the chat adds later follow the rule.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [renaming, setRenaming] = useState<{
    path: string;
    state: "editing" | "refused" | "saving";
    value: string;
  } | null>(null);

  const isExpanded = (path: string) => path.includes("/") === toggled.has(path);
  const expandedIds = new Set(
    allFolders(nodes)
      .map(({ id }) => id)
      .filter(isExpanded),
  );

  const toggle = (path: string) => {
    setToggled((current) => {
      const next = new Set(current);
      if (!next.delete(path)) {
        next.add(path);
      }
      return next;
    });
  };
  const startRename = (node: FileTreeNode) =>
    setRenaming({ path: node.id, state: "editing", value: node.name });

  const relocate = async (
    relocation: SkillBuildRelocation,
  ): Promise<boolean> => {
    if (use.type !== "proposal") {
      return false;
    }
    const problem = skillBuildRelocationProblem(paths, relocation);
    switch (problem) {
      case null:
        return await use.onRelocate(relocation);
      case "invalid":
        notifyUserProblem("expected", tSkills("invalidPath"));
        return false;
      case "taken":
        notifyUserProblem("expected", tSkills("fileExists"));
        return false;
      case "missing":
        // The chat replaced it meanwhile, and the tree already shows that.
        return true;
      default:
        problem satisfies never;
        return panic("Unknown relocation problem");
    }
  };

  // The field closes only once the name is stored, so a refused one or a
  // failed save leaves what was typed.
  const commitRename = (node: FileTreeNode) => {
    if (renaming === null || renaming.state === "saving") {
      return;
    }
    const name = renaming.value.trim();
    if (name === "" || name === node.name) {
      setRenaming(null);
      return;
    }
    setRenaming({ ...renaming, state: "saving" });
    const store = async () => {
      const isStored = await relocate({
        from: node.id,
        to: renamedPath(node.id, name),
      });
      setRenaming((current) => {
        if (current?.path !== node.id) {
          return current;
        }
        return isStored ? null : { ...current, state: "refused" };
      });
    };
    detached(store(), "new-skill.rename-file");
  };

  const noteOf = (node: FileTreeNode): string | undefined => {
    const note = notes.get(node.id);
    if (node.kind === "file" || expandedIds.has(node.id)) {
      return note;
    }
    const files = t("workspaces.filesystem.fileCount", {
      count: countFiles(node),
    });
    return note === undefined ? files : tNew("folderNote", { note, files });
  };

  return (
    <>
      <div className="w-full rounded-xl border p-2">
        <SkillEntryRow
          note={notes.get(SKILL_ENTRY_FILE) ?? tNew("entryNote")}
          onOpen={use.type === "saved" ? use.onOpen : undefined}
        />
        <FileTree
          expandedIds={expandedIds}
          nodes={nodes}
          onSelect={(node) => {
            if (use.type === "saved") {
              use.onOpen();
            } else {
              startRename(node);
            }
          }}
          onToggle={toggle}
          renderName={(node) => (
            <SkillFileName name={node.name} note={noteOf(node)} />
          )}
          renderRenameField={(node) =>
            renaming?.path === node.id && use.type === "proposal" ? (
              <InlineRenameInput
                aria-busy={renaming.state === "saving" || undefined}
                aria-invalid={renaming.state === "refused" || undefined}
                aria-label={t("common.rename")}
                dir="ltr"
                onCancel={() => setRenaming(null)}
                onCommit={() => commitRename(node)}
                onValueChange={(value) =>
                  setRenaming({ path: node.id, state: "editing", value })
                }
                readOnly={renaming.state === "saving"}
                value={renaming.value}
              />
            ) : null
          }
          renderRow={(node, row): ReactNode =>
            use.type === "proposal" ? (
              <ProposedRow
                key={node.id}
                node={node}
                onMove={(from) =>
                  detached(
                    relocate({ from, to: movedPath(from, node.id) }),
                    "new-skill.move-file",
                  )
                }
                onRename={() => startRename(node)}
              >
                {row}
              </ProposedRow>
            ) : (
              row
            )
          }
          selectedId={null}
        />
      </div>
      {use.type === "proposal" && (
        <p className="text-muted-foreground text-sm">{tNew("arrangeHint")}</p>
      )}
    </>
  );
};

const allFolders = (nodes: readonly FileTreeNode[]): FileTreeNode[] =>
  nodes.flatMap((node) => {
    if (node.kind === "file") {
      return [];
    }
    return node.children === undefined
      ? [node]
      : [node, ...allFolders(node.children)];
  });

/** A skill's entry file: always first, and never moved or renamed. */
export const SkillEntryRow = ({
  note,
  onOpen,
}: {
  note: string;
  onOpen?: (() => void) | undefined;
}) => {
  const line = (
    <span
      className={cn(
        "flex h-9 w-full items-center gap-1.5 rounded-sm px-2 text-start text-sm",
        onOpen !== undefined && "hover:bg-muted",
      )}
    >
      <span className="w-3.5 shrink-0" />
      <FileTextIcon className="text-muted-foreground size-4 shrink-0" />
      <SkillFileName name={SKILL_ENTRY_FILE} note={note} />
    </span>
  );
  return onOpen === undefined ? (
    line
  ) : (
    <Button
      className="flex w-full"
      focusRing="inside"
      onClick={onOpen}
      variant="plain"
    >
      {line}
    </Button>
  );
};

const SkillFileName = ({
  name,
  note,
}: {
  name: string;
  note: string | undefined;
}) => (
  <span className="flex min-w-0 flex-1 items-center gap-3">
    <TruncatedText className="min-w-0" render={<bdi dir="ltr" />}>
      {name}
    </TruncatedText>
    {note !== undefined && (
      <TruncatedText
        className="text-muted-foreground ms-auto min-w-0 text-xs"
        render={<bdi />}
      >
        {note}
      </TruncatedText>
    )}
  </span>
);

const DRAGGED_PATH = "skillBuildPath";

type ProposedRowProps = {
  children: ReactNode;
  node: FileTreeNode;
  /** Something was dropped on this folder. */
  onMove: (from: string) => void;
  onRename: () => void;
};

const ProposedRow = ({
  children,
  node,
  onMove,
  onRename,
}: ProposedRowProps) => {
  const t = useTranslations();
  const ref = useRef<HTMLDivElement | null>(null);
  const [isTarget, setIsTarget] = useState(false);
  const isFolder = node.kind === "folder";
  const move = useLatestCallback(onMove);

  useExternalSyncEffect(() => {
    const element = ref.current;
    if (element === null) {
      return undefined;
    }
    const stopDragging = draggable({
      element,
      getInitialData: () => ({ [DRAGGED_PATH]: node.id }),
    });
    if (!isFolder) {
      return stopDragging;
    }
    const stopDropping = dropTargetForElements({
      element,
      canDrop: ({ source }) => {
        const path = source.data[DRAGGED_PATH];
        return (
          typeof path === "string" &&
          path !== node.id &&
          movedPath(path, node.id) !== path &&
          !node.id.startsWith(`${path}/`)
        );
      },
      onDragEnter: () => setIsTarget(true),
      onDragLeave: () => setIsTarget(false),
      onDrop: ({ source }) => {
        setIsTarget(false);
        const path = source.data[DRAGGED_PATH];
        if (typeof path === "string") {
          move(path);
        }
      },
    });
    return () => {
      stopDragging();
      stopDropping();
    };
  }, [isFolder, move, node.id]);

  return (
    <EntityActions
      actions={[
        {
          label: t("common.rename"),
          icon: <PencilIcon />,
          onClick: onRename,
        },
      ]}
      heading={node.name}
      label={t("common.actions")}
    >
      <div
        className={cn(
          "rounded-sm",
          isTarget && "bg-accent ring-primary ring-2 ring-inset",
        )}
        ref={ref}
      >
        {children}
      </div>
    </EntityActions>
  );
};
