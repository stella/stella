import React, { useState } from "react";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  FilePlus2Icon,
  FolderInputIcon,
  FolderPlusIcon,
  LayoutTemplateIcon,
  PlusIcon,
  SquareCheckIcon,
  UploadIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { stellaToast } from "@stll/ui/toast";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useEntitiesCountLimit } from "@/components/workspaces/hooks/use-limits";
import { WorkflowQueryFeedback } from "@/components/workspaces/workflow-query-feedback";
import { DataRoomImport } from "@/features/data-room/data-room-import";
import { SharepointImportDialog } from "@/features/sharepoint/sharepoint-import-dialog";
import {
  SharepointImportMenuItem,
  useSharepointImportOffered,
} from "@/features/sharepoint/sharepoint-menu-item";
import { StyleSetPickerDialog } from "@/features/style-sets/style-set-picker-dialog";
import type {
  DocumentDesign,
  StyleSelection,
} from "@/features/style-sets/style-set-picker-dialog";
import { usePermissions, usePermissionsRefused } from "@/hooks/use-permissions";
import { useTargetFolder } from "@/hooks/use-target-folder";
import { api } from "@/lib/api";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import { useCreateEntities } from "@/lib/workspaces/mutations/entities";
import { useCreateTask } from "@/lib/workspaces/mutations/tasks";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { useIsWorkflowRunning } from "@/lib/workspaces/queries/workspace";
import { workflowActionsDisabled } from "@/lib/workspaces/queries/workspace.logic";
import { NewDocumentFromTemplateDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/new-document-from-template-dialog";

type VirtualAnchor = {
  getBoundingClientRect: () => DOMRect;
};

type ButtonProps = React.ComponentProps<typeof Button>;
type TriggerElement = React.ReactElement<ButtonProps>;

type AddEntityMenuProps = {
  workspaceId: string;
  parentId?: string | null | undefined;
  render?: TriggerElement | undefined;
  onFolderCreated?: ((entityId: string) => void) | undefined;
  /** Controlled open state (for context menus). */
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** Virtual anchor for positioning (right-click). */
  anchor?: VirtualAnchor | null | undefined;
  /**
   * Whether to surface "New task" in the menu. Defaults to true.
   * Set to false on surfaces that don't show tasks by default
   * (e.g. the Files filesystem tree) so the menu doesn't offer an
   * action whose result the user can't see in place.
   */
  showTaskOption?: boolean | undefined;
  /**
   * Skip the menu entirely: clicking the trigger opens the file
   * picker. Used by the table's bottom-row "+" so a single click
   * goes straight to upload without intermediate New-task / New-
   * folder choices the user doesn't want here.
   */
  uploadOnly?: boolean | undefined;
  /**
   * Controls whether file upload and SharePoint import are shown inline
   * beside the Add menu ("files-bar") or kept inside the menu ("menu").
   */
  toolbarMode?: "menu" | "files-bar" | undefined;
};

const SharepointInlineImportButton = ({
  disabled,
  disabledReason,
  onSelect,
  variant = "outline",
}: {
  disabled: boolean;
  disabledReason: string;
  onSelect: () => void;
  variant?: "outline" | "ghost";
}) => {
  const t = useTranslations();
  const offered = useSharepointImportOffered();
  if (!offered) {
    return null;
  }
  return (
    <Button
      disabled={disabled}
      disabledReason={disabledReason}
      onClick={onSelect}
      size="xs"
      variant={variant}
    >
      <FolderInputIcon />
      {t("sharepoint.picker.menuItem")}
    </Button>
  );
};

const withTriggerProps = (
  trigger: TriggerElement,
  props: Pick<ButtonProps, "disabled" | "disabledReason" | "onClick">,
) =>
  // oxlint-disable-next-line react/no-clone-element -- cloneElement attaches the state and click handler onto the caller-supplied render trigger element.
  React.cloneElement(trigger, props);

type RefusedAddTriggerProps = {
  anchor: AddEntityMenuProps["anchor"];
  trigger: TriggerElement;
};

/**
 * The add trigger for who may add nothing. A context menu (one with an
 * anchor) has no visible trigger to explain itself on, so it does not open.
 */
const RefusedAddTrigger = ({ anchor, trigger }: RefusedAddTriggerProps) => {
  const t = useTranslations();
  return anchor === undefined
    ? withTriggerProps(trigger, {
        disabled: true,
        disabledReason: t("errors.api.forbidden"),
      })
    : null;
};

type CreateMenuItemsProps = {
  disabled: boolean;
  onCreateFolder: () => void;
  /** Absent where the menu offers no task. */
  onCreateTask: (() => void) | undefined;
};

const CreateMenuItems = ({
  disabled,
  onCreateFolder,
  onCreateTask,
}: CreateMenuItemsProps) => {
  const t = useTranslations();
  return (
    <>
      {onCreateTask && (
        <MenuItem disabled={disabled} onClick={onCreateTask}>
          <SquareCheckIcon />
          {t("tasks.newTask")}
        </MenuItem>
      )}
      <MenuItem disabled={disabled} onClick={onCreateFolder}>
        <FolderPlusIcon />
        {t("workspaces.newFolder")}
      </MenuItem>
    </>
  );
};

type UploadBlockedMessageOptions = {
  createRefused: boolean;
  isUploadPending: boolean;
  workflowDisabled: boolean;
};

/** The message for why files cannot be added now, or `null` when they can. */
const uploadBlockedMessage = ({
  createRefused,
  isUploadPending,
  workflowDisabled,
}: UploadBlockedMessageOptions) => {
  if (createRefused) {
    return "errors.api.forbidden";
  }
  if (isUploadPending) {
    return "workspaces.files.uploading";
  }
  return workflowDisabled ? "workspaces.files.uploadBlockedByWorkflow" : null;
};

export const AddEntityMenu = ({
  workspaceId,
  parentId,
  render,
  onFolderCreated,
  open,
  onOpenChange,
  anchor,
  showTaskOption = true,
  uploadOnly = false,
  toolbarMode = "menu",
}: AddEntityMenuProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);
  const [styleDialogOpen, setStyleDialogOpen] = useState(false);
  const [sharepointDialogOpen, setSharepointDialogOpen] = useState(false);
  const queryClient = useQueryClient();
  const workflowView = useIsWorkflowRunning(workspaceId);
  const workflowDisabled = workflowActionsDisabled(workflowView);
  const isEntitiesLimitReached = useEntitiesCountLimit(workspaceId);
  const [isUploadPending, createFileEntities] =
    useCreateFileEntities(workspaceId);
  const { data: hasFileProperties } = useSuspenseQuery({
    ...propertiesOptions(workspaceId),
    select: (data) => data.some((p) => p.content.type === "file"),
  });
  const createEntities = useCreateEntities();
  const createTask = useCreateTask();
  const canUseTemplate = usePermissions({ template: ["use"] });
  const createRefused = usePermissionsRefused({ entity: ["create"] });
  const canCreateStyledDocument = usePermissions({
    entity: ["create"],
    styleSet: ["use"],
  });
  const t = useTranslations();
  const { targetFolderId, holdTargetFolder } = useTargetFolder({
    workspaceId,
    parentId: parentId ?? null,
  });
  const openDialog = (setOpen: (open: boolean) => void) => {
    holdTargetFolder();
    setOpen(true);
  };

  if (isEntitiesLimitReached) {
    return null;
  }

  const blockedMessage = uploadBlockedMessage({
    createRefused,
    isUploadPending,
    workflowDisabled,
  });
  const uploadBlockedReason =
    blockedMessage === null ? undefined : t(blockedMessage);
  const isUploadDisabled = uploadBlockedReason !== undefined;
  const isCreationDisabled =
    workflowDisabled || createEntities.isPending || createTask.isPending;

  const handleCreateFolder = () => {
    createEntities.mutate(
      {
        workspaceId,
        type: "manual-input",
        kind: "folder",
        ...(parentId && { parentId }),
        name: t("workspaces.newFolder"),
      },
      {
        onSuccess: (data) => {
          stellaToast.add({
            title: t("success.folderCreated"),
            type: "success",
          });
          onFolderCreated?.(data.entityId);
        },
      },
    );
  };

  const handleUploadClick = () => {
    if (isUploadDisabled) {
      return;
    }
    openFilePicker({
      multiple: true,
      onPick: (files) => {
        createFileEntities({ files, parentId: parentId ?? null });
      },
    });
  };

  const handleCreateDocument = async (
    name: string,
    style: StyleSelection,
    design: DocumentDesign,
  ): Promise<boolean> => {
    const input = {
      ...design,
      name,
      parentId:
        targetFolderId === null ? null : toSafeId<"entity">(targetFolderId),
    };
    const response =
      style.type === "stella"
        ? await idempotentSubmit.run({
            operation: `entities.${workspaceId}.blank-document`,
            body: input,
            send: async (body, replay) =>
              api.entities({ workspaceId })["blank-document"].put(body, replay),
          })
        : await idempotentSubmit.run({
            operation: `entities.${workspaceId}.blank-document-from-style-set`,
            body: {
              ...input,
              styleSetId: toSafeId<"styleSet">(style.styleSetId),
            },
            send: async (body, replay) => {
              const entitiesApi = api.entities({ workspaceId });
              return entitiesApi["blank-document-from-style-set"].put(
                body,
                replay,
              );
            },
          });
    if (response.error) {
      notifyUserError(toAPIError(response.error), t("errors.actionFailed"));
      return false;
    }

    await invalidateChangedEntities({
      queryClient,
      workspaceId,
      entityIds: [response.data.entityId],
    });
    useInspectorTabsStore.getState().openFile({
      id: response.data.fieldId,
      entityId: response.data.entityId,
      label: response.data.fileName,
      fileName: response.data.fileName,
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
      workspaceId,
    });
    return true;
  };

  if (uploadOnly && hasFileProperties) {
    const trigger: TriggerElement = render ?? (
      <Button size="xs" variant="ghost">
        <PlusIcon />
        {t("common.uploadFiles")}
      </Button>
    );
    return (
      <>
        <WorkflowQueryFeedback view={workflowView} />
        <div className="flex size-full min-w-0 items-stretch">
          <div className="min-w-0 flex-1">
            {withTriggerProps(trigger, {
              disabled: isUploadDisabled,
              disabledReason: uploadBlockedReason,
              onClick: handleUploadClick,
            })}
          </div>
          <div className="flex shrink-0 items-center px-1">
            <SharepointInlineImportButton
              disabled={workflowDisabled}
              disabledReason={t("workspaces.files.uploadBlockedByWorkflow")}
              onSelect={() => openDialog(setSharepointDialogOpen)}
              variant="ghost"
            />
          </div>
        </div>
        <SharepointImportDialog
          onOpenChange={setSharepointDialogOpen}
          open={sharepointDialogOpen}
          parentId={targetFolderId}
          workspaceId={workspaceId}
        />
      </>
    );
  }

  const addTrigger = render ?? (
    <Button size="xs" variant="ghost">
      <PlusIcon />
      {t("common.add")}
    </Button>
  );
  const canFillTemplate = canUseTemplate && hasFileProperties;
  const menu =
    createRefused && !canFillTemplate ? (
      <RefusedAddTrigger anchor={anchor} trigger={addTrigger} />
    ) : (
      <Menu onOpenChange={onOpenChange} open={open}>
        <MenuTrigger nativeButton render={addTrigger} />

        <MenuPopup anchor={anchor ?? undefined}>
          <WorkflowQueryFeedback display="menu" view={workflowView} />
          {hasFileProperties && (
            <>
              {!createRefused && (
                <MenuItem
                  disabled={isUploadDisabled}
                  onClick={handleUploadClick}
                >
                  <UploadIcon />
                  {t("common.uploadFiles")}
                </MenuItem>
              )}
              <SharepointImportMenuItem
                disabled={workflowDisabled}
                onSelect={() => openDialog(setSharepointDialogOpen)}
              />
              {canCreateStyledDocument && (
                <MenuItem
                  disabled={workflowDisabled}
                  onClick={() => openDialog(setStyleDialogOpen)}
                >
                  <FilePlus2Icon />
                  {t("styleSets.newDocument")}
                </MenuItem>
              )}
              {canUseTemplate && (
                <MenuItem
                  disabled={workflowDisabled}
                  onClick={() => openDialog(setTemplateDialogOpen)}
                >
                  <LayoutTemplateIcon />
                  {t("templates.newFromTemplate")}
                </MenuItem>
              )}
              {!createRefused && <MenuSeparator />}
            </>
          )}
          {!createRefused && (
            <CreateMenuItems
              disabled={isCreationDisabled}
              onCreateFolder={handleCreateFolder}
              onCreateTask={
                showTaskOption
                  ? () => createTask.mutate(workspaceId)
                  : undefined
              }
            />
          )}
        </MenuPopup>
      </Menu>
    );

  return (
    <>
      {toolbarMode === "files-bar" && hasFileProperties ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            disabled={isUploadDisabled}
            disabledReason={uploadBlockedReason}
            onClick={handleUploadClick}
            size="xs"
            variant="outline"
          >
            <UploadIcon />
            {t("common.uploadFiles")}
          </Button>
          <SharepointInlineImportButton
            disabled={workflowDisabled}
            disabledReason={t("workspaces.files.uploadBlockedByWorkflow")}
            onSelect={() => openDialog(setSharepointDialogOpen)}
          />
          <DataRoomImport
            workspaceId={workspaceId}
            parentId={parentId ?? null}
            blockedReason={uploadBlockedReason}
          />
          {menu}
        </div>
      ) : (
        menu
      )}
      {canUseTemplate && (
        <NewDocumentFromTemplateDialog
          onOpenChange={setTemplateDialogOpen}
          open={templateDialogOpen}
          parentId={targetFolderId}
          workspaceId={workspaceId}
        />
      )}
      <SharepointImportDialog
        onOpenChange={setSharepointDialogOpen}
        open={sharepointDialogOpen}
        parentId={targetFolderId}
        workspaceId={workspaceId}
      />
      {canCreateStyledDocument && (
        <StyleSetPickerDialog
          initialName={t("styleSets.untitledDocument")}
          kind="document"
          onCreate={handleCreateDocument}
          onOpenChange={setStyleDialogOpen}
          open={styleDialogOpen}
          title={t("styleSets.newDocument")}
        />
      )}
    </>
  );
};
