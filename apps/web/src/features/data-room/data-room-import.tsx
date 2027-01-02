import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { ZIP_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import {
  UPLOAD_DOCUMENT_MAX_BYTES,
  UPLOAD_FILE_MIN_BYTES,
} from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import { useTargetFolder } from "@/hooks/use-target-folder";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

import { dataRoomCatalog } from "./data-room-catalog";
import { checkRoomIndex, roomTree } from "./data-room-import.logic";
import type { RoomEntry } from "./data-room-import.logic";
import { useRoomUpload } from "./use-room-upload";

type Props = {
  workspaceId: string;
  parentId: string | null;
  /** Why files cannot be added now, if they cannot. */
  blockedReason: string | undefined;
};

export const DataRoomImport = (props: Props) => (
  <dataRoomCatalog.Provider fallback={null}>
    <ImportDialog key={props.workspaceId} {...props} />
  </dataRoomCatalog.Provider>
);

const ImportDialog = ({ workspaceId, parentId, blockedReason }: Props) => {
  const t = useTranslations();
  const room = dataRoomCatalog.useTranslations();
  const [open, setOpen] = useState(false);
  const { targetFolderId, holdTargetFolder } = useTargetFolder({
    workspaceId,
    parentId,
  });
  const { pending, upload } = useRoomUpload(workspaceId, targetFolderId, () =>
    setOpen(false),
  );
  const reason = pending ? t("workspaces.files.uploading") : blockedReason;
  const blocked = reason !== undefined;

  return (
    <Dialog
      onOpenChange={(next) => {
        if (next) {
          holdTargetFolder();
        }
        setOpen(next);
      }}
      open={open}
    >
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
            onImport={upload}
            reason={reason}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
};

const archiveReader = async () => await import("@/lib/files/read-room-zip");
const indexReader = async () => await import("@/lib/files/read-import-table");
const ImportPanel = ({
  blocked,
  reason,
  onCancel,
  onImport,
}: {
  blocked: boolean;
  reason: string | undefined;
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
  const [failure, setFailure] = useState<string | null>(null);

  const fileLimit = t("workspaces.files.fileTooLarge", {
    limit: UPLOAD_DOCUMENT_MAX_BYTES / (1024 * 1024),
  });

  const preview = (entries: RoomEntry[]) => {
    const next = roomTree(entries);
    const invalid = next?.files.find(
      ({ file }) =>
        file.size < UPLOAD_FILE_MIN_BYTES ||
        file.size > UPLOAD_DOCUMENT_MAX_BYTES,
    );
    if (invalid) {
      const problem =
        invalid.file.size < UPLOAD_FILE_MIN_BYTES
          ? t("workspaces.files.emptyFile")
          : fileLimit;
      setFailure(`${invalid.file.name} · ${problem}`);
      setTree(null);
      return;
    }
    setTree(next);
    setFailure(next ? null : room("dataRoomImport.failed"));
  };

  const readArchive = async (file: File) => {
    setTree(null);
    const { readRoomZip, roomZipFailure, MAX_ROOM_BYTES, MAX_ROOM_ENTRIES } =
      await archiveReader();
    const zip = await readRoomZip(file);
    if (zip.isOk()) {
      preview(zip.value);
      return;
    }
    const issue = roomZipFailure(zip.error);
    if (issue === "archiveLimit") {
      setFailure(
        room("dataRoomImport.archiveLimit", {
          size: MAX_ROOM_BYTES / (1024 * 1024),
          entries: MAX_ROOM_ENTRIES,
        }),
      );
    } else if (issue === "fileLimit") {
      setFailure(`${file.name} · ${fileLimit}`);
    } else {
      setFailure(`${file.name} · ${room("dataRoomImport.failed")}`);
    }
  };

  const readIndex = async (file: File) => {
    setIndex(null);
    const {
      readImportTable,
      exceedsImportTableLimits,
      MAX_IMPORT_TABLE_BYTES,
    } = await indexReader();
    const table = await readImportTable(file);
    if (table.isOk()) {
      setIndex({ name: file.name, rows: table.value });
    } else if (exceedsImportTableLimits(table.error)) {
      setFailure(
        room("dataRoomImport.indexLimit", {
          size: MAX_IMPORT_TABLE_BYTES / (1024 * 1024),
        }),
      );
    } else {
      setFailure(`${file.name} · ${room("dataRoomImport.failed")}`);
    }
  };

  const select = async (file: File, kind: "archive" | "index") => {
    setFailure(null);
    setLoading(true);
    const result = await Result.tryPromise(async () => {
      if (kind === "archive") {
        await readArchive(file);
      } else {
        await readIndex(file);
      }
    });
    setLoading(false);
    if (result.isErr()) {
      setFailure(`${file.name} · ${room("dataRoomImport.failed")}`);
    }
  };

  const ready = tree && !loading && !failure && !blocked;

  return (
    <>
      <DialogPanel className="flex flex-col gap-3">
        <SourceButtons
          loading={loading}
          onFolder={preview}
          onPick={(file, kind) =>
            detached(select(file, kind), "data-room.select")
          }
        />
        {loading && <p role="status">{t("common.loading")}</p>}
        {failure && (
          <div className="flex items-center gap-2" role="alert">
            {failure}
            <Button onClick={() => setFailure(null)} size="xs" variant="ghost">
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
                setFailure(null);
                setIndex(null);
              }}
              size="xs"
              variant="ghost"
            >
              {t("common.remove")}
            </Button>
          </div>
        )}
        {tree && index && <IndexStatus tree={tree} rows={index.rows} />}
        {tree && <FilePreview tree={tree} />}
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button onClick={onCancel} variant="outline">
              {t("common.cancel")}
            </Button>
          }
          main={
            <Button
              disabled={!ready}
              disabledReason={
                blocked ? reason : room("dataRoomImport.description")
              }
              onClick={() => {
                if (tree && ready) {
                  onImport(tree);
                }
              }}
            >
              {t("common.uploadFiles")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};

const SourceButtons = ({
  loading,
  onFolder,
  onPick,
}: {
  loading: boolean;
  onFolder: (entries: RoomEntry[]) => void;
  onPick: (file: File, kind: "archive" | "index") => void;
}) => {
  const t = useTranslations();
  const room = dataRoomCatalog.useTranslations();
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        disabled={loading}
        disabledReason={t("common.loading")}
        onClick={() =>
          openFilePicker({
            accept: ".zip",
            onPick: (files) => onPick(files[0], "archive"),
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
              if (!input.files) {
                return;
              }
              onFolder(
                Array.from(input.files, (file) => ({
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
            onPick: (files) => onPick(files[0], "index"),
          })
        }
        variant="ghost"
      >
        {room("dataRoomImport.index")}
      </Button>
    </div>
  );
};

const IndexStatus = ({
  tree,
  rows,
}: {
  tree: DroppedFileTree;
  rows: string[][];
}) => {
  const room = dataRoomCatalog.useTranslations();
  const comparison = checkRoomIndex(tree, rows);
  return (
    <div role="status">
      {room("dataRoomImport.matches", {
        matched: comparison.matched,
        total: comparison.total,
      })}
      <IssueList
        rows={comparison.unchecked}
        label={room("dataRoomImport.unmatched")}
      />
      <IssueList
        rows={comparison.repeated}
        label={room("dataRoomImport.repeated")}
      />
      <IssueList
        rows={comparison.unlisted}
        label={room("dataRoomImport.unlisted")}
      />
    </div>
  );
};

const IssueList = ({ label, rows }: { label: string; rows: string[] }) => {
  const format = useFormatter();
  if (!rows.length) {
    return null;
  }
  return (
    <div className="mt-2 text-sm">
      {label} ({format.number(rows.length)})
      <ScrollArea axis="vertical" className="max-h-28">
        <ul className="text-muted-foreground text-sm">
          {[...new Set(rows)].slice(0, 50).map((row) => (
            <li className="wrap-anywhere" dir="auto" key={row}>
              {row}
            </li>
          ))}
        </ul>
      </ScrollArea>
    </div>
  );
};

const FilePreview = ({ tree }: { tree: DroppedFileTree }) => {
  const t = useTranslations();
  return (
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
  );
};
