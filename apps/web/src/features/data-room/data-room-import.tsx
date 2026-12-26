import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { ZIP_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@stll/ui/dialog";
import { openFilePicker } from "@stll/ui/file-picker";
import { FolderInputIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";
import { detached } from "@/lib/detached";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";

import { dataRoomCatalog } from "./data-room-catalog";
import { checkRoomIndex, roomTree } from "./data-room-import.logic";
import type { RoomEntry } from "./data-room-import.logic";

type Props = {
  workspaceId: string;
  parentId: string | null;
  disabled: boolean;
};

export const DataRoomImport = (props: Props) => (
  <dataRoomCatalog.Provider fallback={null}>
    <ImportDialog
      key={JSON.stringify([props.workspaceId, props.parentId])}
      {...props}
    />
  </dataRoomCatalog.Provider>
);

const ImportDialog = ({ workspaceId, parentId, disabled }: Props) => {
  const t = useTranslations();
  const room = dataRoomCatalog.useTranslations();
  const [open, setOpen] = useState(false);
  const [pending, upload] = useCreateFileEntities(workspaceId);
  const blocked = disabled || pending;
  const reason = pending
    ? t("workspaces.files.uploading")
    : t("workspaces.files.uploadBlockedByWorkflow");

  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <DialogTrigger
        render={
          <Button
            disabled={blocked}
            disabledReason={reason}
            size="xs"
            variant="outline"
          />
        }
      >
        <FolderInputIcon />
        {room("dataRoomImport.title")}
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{room("dataRoomImport.title")}</DialogTitle>
          <DialogDescription>
            {room("dataRoomImport.description")}
          </DialogDescription>
        </DialogHeader>
        {open && (
          <ImportPanel
            blocked={blocked}
            onCancel={() => setOpen(false)}
            onImport={(tree) => {
              upload({ tree, parentId });
              setOpen(false);
            }}
            reason={reason}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
};

const ImportPanel = ({
  blocked,
  reason,
  onCancel,
  onImport,
}: {
  blocked: boolean;
  reason: string;
  onCancel: () => void;
  onImport: (tree: DroppedFileTree) => void;
}) => {
  const t = useTranslations();
  const room = dataRoomCatalog.useTranslations();
  const [tree, setTree] = useState<DroppedFileTree | null>(null);
  const [index, setIndex] = useState<{ name: string; rows: string[][] } | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const read = async (load: () => Promise<void>) => {
    setFailed(false);
    setLoading(true);
    const result = await Result.tryPromise(load);
    setLoading(false);
    if (result.isErr()) {
      setFailed(true);
    }
  };

  const preview = (entries: RoomEntry[]) => {
    const next = roomTree(entries);
    setTree(next);
    setFailed(!next);
  };

  const comparison = tree && index && checkRoomIndex(tree, index.rows);
  const ready = tree && !loading && !failed && !blocked;

  return (
    <>
      <DialogPanel className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={loading}
            disabledReason={t("common.loading")}
            onClick={() =>
              openFilePicker({
                accept: ".zip",
                onPick: (files) => {
                  const file = files[0];
                  setTree(null);
                  detached(
                    read(async () => {
                      const { readRoomZip } =
                        await import("@/lib/read-room-zip");
                      preview(await readRoomZip(file));
                    }),
                    "data-room.read-zip",
                  );
                },
              })
            }
            variant="outline"
          >
            <bdi>{ZIP_FILE_FORMAT.label}</bdi>
          </Button>
          <Button
            disabled={loading}
            disabledReason={t("common.loading")}
            onClick={() => {
              // openFilePicker only handles individual files.
              const input = document.createElement("input");
              input.type = "file";
              input.webkitdirectory = true;
              input.hidden = true;
              input.addEventListener("cancel", () => input.remove(), {
                once: true,
              });
              input.addEventListener(
                "change",
                () => {
                  input.remove();
                  preview(
                    Array.from(input.files ?? [], (file) => ({
                      file,
                      path: file.webkitRelativePath,
                    })),
                  );
                },
                { once: true },
              );
              document.body.append(input);
              input.click();
            }}
            variant="outline"
          >
            <EntityKindIcon kind="folder" folderState="expanded" />
            {t("common.folder")}
          </Button>
          <Button
            disabled={loading}
            disabledReason={t("common.loading")}
            onClick={() =>
              openFilePicker({
                accept: ".csv,.tsv,.xlsx",
                onPick: (files) => {
                  const file = files[0];
                  setIndex(null);
                  detached(
                    read(async () => {
                      const { readImportTable } =
                        await import("@/lib/read-import-table");
                      const rows = await readImportTable(file);
                      setIndex({ name: file.name, rows });
                    }),
                    "data-room.read-index",
                  );
                },
              })
            }
            variant="ghost"
          >
            {room("dataRoomImport.index")}
          </Button>
        </div>
        {loading && <p role="status">{t("common.loading")}</p>}
        {failed && (
          <div className="flex items-center gap-2" role="alert">
            {room("dataRoomImport.failed")}
            <Button onClick={() => setFailed(false)} size="xs" variant="ghost">
              {t("common.close")}
            </Button>
          </div>
        )}
        {index && (
          <div className="flex items-center gap-2">
            <TruncatedText>
              <bdi>{index.name}</bdi>
            </TruncatedText>
            <Button
              onClick={() => {
                setFailed(false);
                setIndex(null);
              }}
              size="xs"
              variant="ghost"
            >
              {t("common.remove")}
            </Button>
          </div>
        )}
        {comparison && (
          <div role="status">
            {room("dataRoomImport.matches", {
              matched: comparison.matched,
              total: comparison.total,
            })}
            {comparison.unchecked.length > 0 && (
              <ScrollArea axis="vertical" className="max-h-28">
                <ul className="text-muted-foreground text-sm">
                  {[...new Set(comparison.unchecked)]
                    .slice(0, 50)
                    .map((row) => (
                      <li dir="auto" key={row}>
                        {row}
                      </li>
                    ))}
                </ul>
              </ScrollArea>
            )}
          </div>
        )}
        {tree && (
          <div>
            {t("workspaces.filesystem.fileCount", { count: tree.files.length })}
            <ScrollArea axis="vertical" className="max-h-48">
              <ul className="text-muted-foreground text-sm">
                {tree.files.slice(0, 100).map(({ pathSegments }) => (
                  <li
                    className="wrap-anywhere"
                    dir="auto"
                    key={pathSegments.join("/")}
                  >
                    {pathSegments.join("/")}
                  </li>
                ))}
              </ul>
            </ScrollArea>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button onClick={onCancel} variant="ghost">
          {t("common.cancel")}
        </Button>
        <Button
          disabled={!ready}
          disabledReason={blocked ? reason : room("dataRoomImport.description")}
          onClick={() => {
            if (tree && ready) {
              onImport(tree);
            }
          }}
        >
          {t("common.uploadFiles")}
        </Button>
      </DialogFooter>
    </>
  );
};
