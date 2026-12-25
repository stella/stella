import { useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { FileCheckIcon, SaveIcon } from "@stll/ui/icons";
import { MenuItem, MenuPopup } from "@stll/ui/menu";
import { SplitButton } from "@stll/ui/split-button";
import { stellaToast } from "@stll/ui/toast";

import { openEntityInInspector } from "@/components/chat/entity-open";
import { SaveToMatterDialog } from "@/components/save-to-matter-dialog";
import type { SaveToMatterDestination } from "@/components/save-to-matter-dialog";
import {
  chatFileDocumentsOptions,
  rememberSavedChatFile,
  saveChatFile,
} from "@/features/chat/chat-file-documents-queries";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspacesKeys } from "@/lib/workspaces/queries";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { navigateToWorkspaceFolder } from "@/lib/workspaces/reveal-navigation";
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

export type GeneratedFilesChat = {
  activeOrganizationId: string;
  threadRef: ChatThreadRef;
};

type UseGeneratedFileSavesOptions = {
  chat: GeneratedFilesChat;
  /** The card shows a file stella stores, so there is something to save. */
  hasStoredFile: boolean;
};

/**
 * Saving a chat's files to a matter from their card: where each one went, the
 * busy state, and the matter picker. A failed read of where they went leaves
 * the save on offer, since saving a file again answers with its document.
 */
const useGeneratedFileSaves = ({
  chat: { activeOrganizationId, threadRef },
  hasStoredFile,
}: UseGeneratedFileSavesOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const canSave = usePermissions({ entity: ["create"] });
  const { id: userId } = useAuthenticatedUser();
  const documentsOptions = chatFileDocumentsOptions({
    activeOrganizationId,
    threadRef,
    userId,
  });
  const documentsView = queryView(
    useQuery({ ...documentsOptions, enabled: hasStoredFile }),
  );
  useQueryViewError(documentsView, "generatedFilesCard:file-documents");
  const [pickerFileId, setPickerFileId] = useState<string | null>(null);
  const pickerSlot = useRef<HTMLElement | null>(null);
  const [savingFileId, setSavingFileId] = useState<string | null>(null);
  const savingRef = useRef(false);
  const chatMatterId =
    threadRef.scope === "workspace" ? threadRef.workspaceId : null;

  /** Saves the file; resolves whether it was saved. */
  const save = async (
    fileId: string,
    destination: SaveToMatterDestination,
  ): Promise<boolean> => {
    if (savingRef.current) {
      return false;
    }
    savingRef.current = true;
    setSavingFileId(fileId);
    const result = await Result.tryPromise(async () => {
      const saved = await saveChatFile({
        fileId,
        threadId: threadRef.threadId,
        ...destination,
      });
      await rememberSavedChatFile({
        chat: { activeOrganizationId, threadRef, userId },
        queryClient,
        saved,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: documentsOptions.queryKey }),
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
    setSavingFileId(null);
    if (Result.isError(result)) {
      notifyUserError(result.error, t("clauses.saveFailed"));
      return false;
    }
    stellaToast.add({
      title: t("common.saved"),
      type: "success",
    });
    return true;
  };

  const saveToPicked = async (destination: SaveToMatterDestination) =>
    pickerFileId === null ? false : await save(pickerFileId, destination);

  /** The file's document, in the matter it was last saved to. */
  const documentOf = (fileId: string) => {
    if (documentsView.type !== "items") {
      return undefined;
    }
    return documentsView.items.documents.find(
      (document) => document.fileId === fileId,
    );
  };

  return {
    canSave,
    chatMatterId,
    /** Opens the picker; `slot` holds the file's buttons, which a save replaces. */
    chooseMatter: (fileId: string, slot: HTMLElement | null) => {
      pickerSlot.current = slot;
      setPickerFileId(fileId);
    },
    dialog: (
      <SaveToMatterDialog
        finalFocus={() => pickerSlot.current?.querySelector("button") ?? true}
        onClose={() => setPickerFileId(null)}
        onSave={saveToPicked}
        open={pickerFileId !== null}
        saving={savingFileId !== null}
      />
    ),
    documentOf,
    saveTo: (fileId: string, workspaceId: string) => {
      detached(
        save(fileId, { workspaceId, parentId: null }),
        "generated-files-card.save",
      );
    },
    savingFileId,
  };
};

export type GeneratedFileSaves = ReturnType<typeof useGeneratedFileSaves>;

type GeneratedFileSavesScopeProps = UseGeneratedFileSavesOptions & {
  children: (saves: GeneratedFileSaves) => React.ReactNode;
};

/** Gives a card that belongs to a stored chat its saves, and their dialog. */
export const GeneratedFileSavesScope = ({
  children,
  ...options
}: GeneratedFileSavesScopeProps) => {
  const saves = useGeneratedFileSaves(options);
  return (
    <>
      {children(saves)}
      {saves.dialog}
    </>
  );
};

type GeneratedFileSaveControlProps = {
  fileId: string;
  fileName: string;
  saves: GeneratedFileSaves;
};

/**
 * One file's save: one click into the chat's matter, or the matter picker
 * when the chat has none; once saved, the click opens the document.
 */
const GeneratedFileSaveButtons = ({
  chooseMatter,
  fileId,
  fileName,
  saves,
}: GeneratedFileSaveControlProps & { chooseMatter: () => void }) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const router = useRouter();
  const document = saves.documentOf(fileId);
  const { canSave, chatMatterId } = saves;
  const saving = saves.savingFileId === fileId;
  const named = (label: string) => `${label}: ${fileName}`;
  const busyReason =
    saves.savingFileId === null ? undefined : t("common.saving");

  const open = async ({
    entityId,
    workspaceId,
  }: {
    entityId: string;
    workspaceId: string;
  }) => {
    const result = await openEntityInInspector({
      documentOnScreen: getCurrentWorkspaceDocument(router.state.matches),
      entityId,
      label: fileName,
      workspaceId,
    });
    if (result.type === "folder") {
      await navigateToWorkspaceFolder({
        folderId: result.entityId,
        navigate,
        router,
        queryClient,
        targetWorkspaceId: result.workspaceId,
      });
    }
  };

  const primary = ((): { label: string; onClick: () => void } => {
    if (document !== undefined) {
      return {
        label: t("flows.runs.openDocument"),
        onClick: () => {
          detached(open(document), "generated-files-card.open-document");
        },
      };
    }
    if (chatMatterId !== null) {
      return {
        label: t("common.save"),
        onClick: () => saves.saveTo(fileId, chatMatterId),
      };
    }
    return {
      label: t("common.selectAMatter"),
      onClick: chooseMatter,
    };
  })();
  const Icon = document === undefined ? SaveIcon : FileCheckIcon;
  const icon = <Icon aria-hidden="true" className="size-3.5" />;

  if (!canSave && document === undefined) {
    return null;
  }
  // The picker is the only save here, or a member who may not save only opens.
  if (!canSave || (document === undefined && chatMatterId === null)) {
    return (
      <Button
        aria-label={named(primary.label)}
        disabled={busyReason !== undefined}
        disabledReason={busyReason}
        icon={icon}
        loading={saving}
        onClick={primary.onClick}
        size="icon-xs"
        tooltip={primary.label}
        type="button"
        variant="ghost"
      />
    );
  }
  return (
    <SplitButton
      menu={
        <MenuPopup align="end">
          <MenuItem onClick={chooseMatter}>
            {t("common.selectAMatter")}
          </MenuItem>
        </MenuPopup>
      }
      menuDisabledReason={busyReason}
      menuLabel={named(t("common.selectAMatter"))}
      onPrimaryClick={primary.onClick}
      primaryContent="icon"
      primaryDisabledReason={busyReason}
      primaryLabel={named(primary.label)}
      primaryLoading={saving}
      variant="ghost"
    >
      {icon}
    </SplitButton>
  );
};

/** One file's buttons, in one width whatever they offer: the row never shifts. */
export const GeneratedFileSaveControl = (
  props: GeneratedFileSaveControlProps,
) => {
  const { fileId, saves } = props;
  const slot = useRef<HTMLSpanElement>(null);
  return (
    <span className="flex w-14 shrink-0 justify-end" ref={slot}>
      <GeneratedFileSaveButtons
        {...props}
        chooseMatter={() => saves.chooseMatter(fileId, slot.current)}
      />
    </span>
  );
};
