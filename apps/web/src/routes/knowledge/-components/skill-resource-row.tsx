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
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { type EntityAction, EntityActions } from "@stll/ui/entity-actions";
import { openFilePicker } from "@stll/ui/file-picker";
import { DownloadIcon, UploadIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import type { FileTreeNode } from "@/components/file-tree/file-tree";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import type { WebApiRoutes } from "@/lib/api-contract";
import { apiUrl } from "@/lib/api-url";
import { detached } from "@/lib/detached";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { getExportFileName } from "@/lib/export-download";
import { fetchAuthenticatedDownload } from "@/lib/files/storage-fetch";
import { downloadFile } from "@/lib/utils";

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
  );
};

export type ResourceOperations = {
  skillId: string;
  /** The copy on screen is the one downloaded. */
  state: SkillState;
  upload: (files: readonly File[], folder: string) => void;
  replace: (path: string, file: File) => void;
  move: (path: string, destination: string) => void;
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
  children: ReactNode;
};

export function SkillResourceRow({
  node,
  path,
  editable,
  hasOriginal,
  operations,
  children,
}: Props) {
  const t = useTranslations();
  const { skillId, state, move, replace, upload, replacing } = operations;
  const folder = node.kind === "folder";
  const canReplace =
    !folder && editable && !hasOriginal && !isKnownBinaryResourcePath(path);
  const [candidate, setCandidate] = useState<File | null>(null);
  const [moving, setMoving] = useState(false);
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
        upload(others, folder ? path : path.split("/").slice(0, -1).join("/"));
      }
    },
  });
  const moveHere = useLatestCallback((source: string) => {
    const name = source.split("/").at(-1) ?? source;
    move(source, `${path}/${name}`);
  });
  useExternalSyncEffect(() => {
    const element = ref.current;
    if (!editable || !element) {
      return undefined;
    }
    if (!folder) {
      return draggable({
        element,
        getInitialData: () => ({ skillId, skillResourcePath: path }),
      });
    }
    return dropTargetForElements({
      element,
      canDrop: ({ source }) =>
        source.data["skillId"] === skillId &&
        typeof source.data["skillResourcePath"] === "string" &&
        source.data["skillResourcePath"].split("/").slice(0, -1).join("/") !==
          path,
      onDragEnter: () => setMoving(true),
      onDragLeave: () => setMoving(false),
      onDrop: ({ source }) => {
        setMoving(false);
        const sourcePath = source.data["skillResourcePath"];
        if (typeof sourcePath === "string") {
          moveHere(sourcePath);
        }
      },
    });
  }, [ref, editable, folder, skillId, path, moveHere]);

  const selecting = !folder && operations.selected !== null;
  const row = (
    <div
      ref={ref}
      className={cn(
        "rounded-sm",
        selecting && "flex items-center gap-1",
        (moving || isDropTarget) && "bg-accent ring-primary ring-2 ring-inset",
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
  if (!containsSkillFile(node)) {
    return row;
  }

  const download = async () =>
    await downloadSkillFile(
      { fileName: node.name, id: node.id, skillId, state },
      t("knowledge.agentSkills.resourceDownloadFailed"),
    );
  const actions: EntityAction[] = [
    {
      label: t("common.download"),
      disabled: folder && operations.downloading,
      icon: <DownloadIcon />,
      onClick: () =>
        folder
          ? operations.archive({ folder: path })
          : detached(download(), "skill-editor.download"),
    },
  ];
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
              <AlertDialogClose render={<Button variant="ghost" />}>
                {t("common.cancel")}
              </AlertDialogClose>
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
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </>
  );
}
