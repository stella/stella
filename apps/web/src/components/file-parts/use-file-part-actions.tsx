import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { SaveToMatterDialog } from "@/components/save-to-matter-dialog";
import type { SaveToMatterDestination } from "@/components/save-to-matter-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { downloadFilePart, saveFilePart } from "@/lib/files/file-part-queries";
import { workspacesKeys } from "@/lib/workspaces/queries";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

type FilePartSource = { fieldId: string; workspaceId: string };

/**
 * Download and save-to-matter for the parts of one file, shared by every
 * container: the busy state of each, and the matter picker's dialog.
 */
export const useFilePartActions = ({
  fieldId,
  workspaceId,
}: FilePartSource) => {
  const t = useTranslations();
  const canSave = usePermissions({ entity: ["create"] });
  const queryClient = useQueryClient();
  const [pickerPart, setPickerPart] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  /** Saves the part; resolves whether it was saved. */
  const save = async (
    part: string,
    destination: SaveToMatterDestination,
  ): Promise<boolean> => {
    if (savingRef.current) {
      return false;
    }
    savingRef.current = true;
    setSaving(true);
    const result = await Result.tryPromise(async () => {
      const saved = await saveFilePart({
        workspaceId,
        fieldId,
        part,
        destinationWorkspaceId: destination.workspaceId,
        parentId: destination.parentId,
      });
      await Promise.all([
        invalidateChangedEntities({
          queryClient,
          workspaceId: saved.workspaceId,
          entityIds: [saved.entityId],
        }),
        queryClient.invalidateQueries({
          queryKey: workspacesKeys.overview(saved.workspaceId),
        }),
        queryClient.invalidateQueries({ queryKey: workspacesKeys.all }),
      ]);
    });
    savingRef.current = false;
    setSaving(false);
    if (Result.isError(result)) {
      notifyUserError(result.error, t("errors.actionFailed"));
      return false;
    }
    stellaToast.add({
      title: t("workspaces.copyToMatter.copied"),
      type: "success",
    });
    return true;
  };

  const download = (part: string): void => {
    setDownloading((current) => new Set(current).add(part));
    detached(
      (async () => {
        const result = await Result.tryPromise(
          async () => await downloadFilePart({ workspaceId, fieldId, part }),
        );
        setDownloading((current) => {
          const next = new Set(current);
          next.delete(part);
          return next;
        });
        if (Result.isError(result)) {
          notifyUserError(result.error, t("workspaces.files.downloadFailed"));
        }
      })(),
      "file-part.download",
    );
  };

  const saveToPicked = async (destination: SaveToMatterDestination) =>
    pickerPart === null ? false : await save(pickerPart, destination);

  const dialog = (
    <SaveToMatterDialog
      excludeWorkspaceId={workspaceId}
      onClose={() => setPickerPart(null)}
      onSave={saveToPicked}
      open={pickerPart !== null}
      saving={saving}
    />
  );

  return {
    canSave,
    saving,
    /** Saves the part into the matter the file belongs to. */
    saveHere: (part: string) => {
      detached(
        save(part, { workspaceId, parentId: null }),
        "file-part.save-here",
      );
    },
    /** Opens the matter picker for the part. */
    chooseMatter: (part: string) => {
      setPickerPart(part);
    },
    download,
    isDownloading: (part: string) => downloading.has(part),
    dialog,
  };
};

export type FilePartActions = ReturnType<typeof useFilePartActions>;
