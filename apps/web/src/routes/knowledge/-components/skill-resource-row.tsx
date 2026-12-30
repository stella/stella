import { type ReactNode, useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { isKnownBinaryResourcePath } from "@stll/skills/format";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DecisionBar } from "@stll/ui/decision-bar";
import { type EntityAction, EntityActions } from "@stll/ui/entity-actions";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  DownloadIcon,
  FolderInputIcon,
  PencilIcon,
  Trash2Icon,
  UploadIcon,
} from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import type { FileTreeNode } from "@/components/file-tree/file-tree";
import { fileTreeDropFolder } from "@/components/file-tree/file-tree-drop.logic";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import type { WebApiRoutes } from "@/lib/api-contract";
import { apiUrl } from "@/lib/api-url";
import { detached } from "@/lib/detached";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { getExportFileName } from "@/lib/export-download";
import { fetchAuthenticatedDownload } from "@/lib/files/storage-fetch";
import { downloadFile } from "@/lib/utils";

import type { SkillPathMove } from "./skill-tree-paths.logic";

export const downloadSkillArchive = async (
  {
    selection,
    skillId,
    state,
  }: Pick<ResourceOperations, "skillId" | "state"> & {
    selection: Parameters<ResourceOperations["archive"]>[0];
  },
  fallback: string,
) => {
  const result = await fetchAuthenticatedDownload({
    url: apiUrl(
      `/skills/${encodeURIComponent(skillId)}/resources/archive?state=${state}`,
    ),
    jsonBody: selection,
  });
  if (Result.isError(result)) {
    notifyUserError(result.error, fallback);
    return;
  }
  downloadFile(
    result.value.blob,
    getExportFileName(result.value.contentDisposition) ?? "files.zip",
    "archive",
  );
};

/** Saves the file as it was given to the skill. */
export const downloadSkillFile = async (
  {
    fileName,
    id,
    skillId,
    state,
  }: Pick<ResourceOperations, "skillId" | "state"> & {
    fileName: string;
    id: string;
  },
  fallback: string,
) => {
  const query = new URLSearchParams({ resourceId: id, state });
  const result = await fetchAuthenticatedDownload({
    url: apiUrl(
      `/skills/${encodeURIComponent(skillId)}/resources/download?${query.toString()}`,
    ),
  });
  if (Result.isError(result)) {
    notifyUserError(result.error, fallback);
    return;
  }
  downloadFile(
    result.value.blob,
    getExportFileName(result.value.contentDisposition) ?? fileName,
    "skill-resource",
  );
};

export type ResourceOperations = {
  skillId: string;
  /** The copy on screen is the one downloaded. */
  state: SkillState;
  upload: (files: readonly File[], folder: string) => void;
  replace: (path: string, file: File) => void;
  move: (files: SkillPathMove[], folders: SkillPathMove[]) => void;
  replacing: boolean;
  downloading: boolean;
  archive: (
    selection: WebApiRoutes["skills"][":skillId"]["resources"]["archive"]["post"]["body"],
  ) => void;
  selected: ReadonlySet<string> | null;
  toggle: (id: string) => void;
};

export const containsSkillFile = (node: FileTreeNode): boolean =>
  node.kind === "file" || (node.children?.some(containsSkillFile) ?? false);

export const extensionOf = (name: string) =>
  /\.[^./]+$/u.exec(name)?.[0]?.toLowerCase();

type Props = {
  node: FileTreeNode;
  path: string;
  editable: boolean;
  hasOriginal: boolean;
  operations: ResourceOperations;
  onMove: () => void;
  onRename: () => void;
  onDelete: () => void;
  children: ReactNode;
};

export function SkillResourceRow({
  node,
  path,
  editable,
  hasOriginal,
  operations,
  onMove,
  onRename,
  onDelete,
  children,
}: Props) {
  const t = useTranslations();
  const { skillId, state, replace, upload, replacing } = operations;
  const folder = node.kind === "folder";
  const canReplace =
    !folder && editable && !hasOriginal && !isKnownBinaryResourcePath(path);
  const [candidate, setCandidate] = useState<File | null>(null);
  const { ref, isDropTarget } = useExternalFileDrop({
    enabled: editable,
    exceptionScope: {
      type: "handler",
      handlerId: "knowledge.skill-files.drop",
    },
    onDrop(files) {
      const match = folder
        ? undefined
        : files.find(
            (file) => file.name.toLowerCase() === node.name.toLowerCase(),
          );
      if (match !== undefined) {
        if (canReplace) {
          setCandidate(match);
        } else {
          notifyUserProblem("expected", t("knowledge.agentSkills.fileExists"), {
            description: t("knowledge.agentSkills.renameFile"),
          });
        }
      }
      const others =
        match !== undefined ? files.filter((file) => file !== match) : files;
      if (others.length) {
        upload(
          others,
          fileTreeDropFolder({
            isFolder: folder,
            id: path,
            parentId: path.split("/").slice(0, -1).join("/"),
          }) ?? "",
        );
      }
    },
  });
  const selecting = !folder && operations.selected !== null;
  const row = (
    <div
      ref={ref}
      className={cn(
        "rounded-sm",
        selecting && "flex items-center gap-1",
        isDropTarget && "bg-accent ring-primary ring-2 ring-inset",
      )}
    >
      {selecting ? (
        <>
          <Checkbox
            aria-label={path}
            checked={operations.selected?.has(node.id) ?? false}
            onCheckedChange={() => operations.toggle(node.id)}
          />
          <div className="min-w-0 flex-1">{children}</div>
        </>
      ) : (
        children
      )}
    </div>
  );
  if (!editable && !containsSkillFile(node)) {
    return row;
  }

  const download = async () =>
    await downloadSkillFile(
      { fileName: node.name, id: node.id, skillId, state },
      t("knowledge.agentSkills.resourceDownloadFailed"),
    );
  const actions: EntityAction[] = [];
  if (containsSkillFile(node)) {
    actions.push({
      label: t("common.download"),
      disabled: folder && operations.downloading,
      icon: <DownloadIcon />,
      onClick: () =>
        folder
          ? operations.archive({ folder: path })
          : detached(download(), "skill-editor.download"),
    });
  }
  if (editable) {
    actions.push(
      { label: t("common.moveTo"), icon: <FolderInputIcon />, onClick: onMove },
      {
        label: t("knowledge.agentSkills.renameFile"),
        icon: <PencilIcon />,
        onClick: onRename,
      },
    );
  }
  if (canReplace) {
    actions.push({
      label: t("fileDetail.uploadNewVersion"),
      icon: <UploadIcon />,
      disabled: replacing,
      onClick: () =>
        openFilePicker({
          accept: extensionOf(node.name),
          onPick: ([file]) => replace(path, file),
        }),
    });
  }
  if (editable) {
    actions.push({
      label: t("common.delete"),
      icon: <Trash2Icon />,
      variant: "destructive",
      onClick: onDelete,
    });
  }
  return (
    <>
      <EntityActions
        actions={actions}
        label={t("common.actions")}
        heading={node.name}
      >
        {row}
      </EntityActions>
      {canReplace && candidate && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setCandidate(null);
            }
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("knowledge.agentSkills.uploadResourceVersion", {
                  name: node.name,
                })}
              </AlertDialogTitle>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <DecisionBar
                footer
                cancel={
                  <AlertDialogClose render={<Button variant="outline" />}>
                    {t("common.cancel")}
                  </AlertDialogClose>
                }
                main={
                  <Button
                    disabled={replacing}
                    disabledReason={t("common.saving")}
                    onClick={() => {
                      replace(path, candidate);
                      setCandidate(null);
                    }}
                  >
                    {t("fileDetail.uploadNewVersion")}
                  </Button>
                }
              />
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </>
  );
}
