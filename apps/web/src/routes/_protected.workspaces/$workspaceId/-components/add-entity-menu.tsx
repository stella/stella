import React, { useState } from "react";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { ENTITY_NAME_MAX_LENGTH } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  FilePlus2Icon,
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
import { CreateNamedItemDialog } from "@/components/workspaces/create-named-item-dialog";
import { useEntitiesCountLimit } from "@/components/workspaces/hooks/use-limits";
import { WorkflowQueryFeedback } from "@/components/workspaces/workflow-query-feedback";
import { SharepointImportDialog } from "@/features/sharepoint/sharepoint-import-dialog";
import { SharepointImportMenuItem } from "@/features/sharepoint/sharepoint-menu-item";
import { StyleSetPickerDialog } from "@/features/style-sets/style-set-picker-dialog";
import type { StyleSelection } from "@/features/style-sets/style-set-picker-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { DOCX_MIME } from "@/lib/consts";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import { useCreateEntities } from "@/lib/workspaces/mutations/entities";
import { useCreateTask } from "@/lib/workspaces/mutations/tasks";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { useIsWorkflowRunning } from "@/lib/workspaces/queries/workspace";
import { workflowActionsDisabled } from "@/lib/workspaces/queries/workspace.logic";
import { NewDocumentFromTemplateDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/new-document-from-template-dialog";

type VirtualAnchor = {
  getBoundingClientRect: () => DOMRect;
};

type AddEntityMenuProps = {
  workspaceId: string;
  parentId?: string | null | undefined;
  render?: React.ReactElement | undefined;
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
}: AddEntityMenuProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);
  const [styleDialogOpen, setStyleDialogOpen] = useState(false);
  const [sharepointDialogOpen, setSharepointDialogOpen] = useState(false);
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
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
  const canCreateStyledDocument = usePermissions({
    entity: ["create"],
    styleSet: ["use"],
  });
  const t = useTranslations();

  if (isEntitiesLimitReached) {
    return null;
  }

  const isUploadDisabled = workflowDisabled || isUploadPending;
  const isCreationDisabled =
    workflowDisabled || createEntities.isPending || createTask.isPending;

  const handleCreateFolder = async (name: string) => {
    const created = await Result.tryPromise(async () =>
      createEntities.mutateAsync({
        workspaceId,
        type: "manual-input",
        kind: "folder",
        ...(parentId && { parentId }),
        name,
      }),
    );
    if (Result.isError(created)) {
      return false;
    }
    stellaToast.add({ title: t("success.folderCreated"), type: "success" });
    onFolderCreated?.(created.value.entityId);
    return true;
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
  ): Promise<boolean> => {
    const input = {
      name,
      parentId: parentId ? toSafeId<"entity">(parentId) : null,
    };
    const response =
      style.type === "stella"
        ? await idempotentSubmit.run({
            operation: 'api.entities({workspaceId})["blank-document"]',
            body: input,
            send: async (body) =>
              api.entities({ workspaceId })["blank-document"].put(body),
          })
        : await idempotentSubmit.run({
            operation:
              'api.entities({workspaceId})["blank-document-from-style-set"]',
            body: {
              ...input,
              styleSetId: toSafeId<"styleSet">(style.styleSetId),
            },
            send: async (body) => {
              const entitiesApi = api.entities({ workspaceId });
              return entitiesApi["blank-document-from-style-set"].put(body);
            },
          });
    if (response.error) {
      notifyUserError(toAPIError(response.error), t("errors.actionFailed"));
      return false;
    }

    await queryClient.invalidateQueries({
      queryKey: entitiesKeys.all(workspaceId),
    });
    useInspectorTabsStore.getState().openFile({
      id: response.data.fieldId,
      entityId: response.data.entityId,
      label: response.data.fileName,
      fileName: response.data.fileName,
      mimeType: DOCX_MIME,
      pdfFileId: null,
      workspaceId,
    });
    return true;
  };

  if (uploadOnly && hasFileProperties) {
    const trigger = render ?? (
      <Button size="xs" variant="ghost">
        <PlusIcon />
        {t("common.uploadFiles")}
      </Button>
    );
    return (
      <>
        <WorkflowQueryFeedback view={workflowView} />
        {/* oxlint-disable-next-line react/no-clone-element -- cloneElement attaches the click handler onto the caller-supplied render trigger element. */}
        {React.cloneElement(trigger, { onClick: handleUploadClick })}
      </>
    );
  }

  return (
    <>
      <Menu onOpenChange={onOpenChange} open={open}>
        <MenuTrigger
          nativeButton
          render={
            render ?? (
              <Button size="xs" variant="ghost">
                <PlusIcon />
                {t("common.add")}
              </Button>
            )
          }
        />

        <MenuPopup anchor={anchor ?? undefined}>
          <WorkflowQueryFeedback display="menu" view={workflowView} />
          {hasFileProperties && (
            <>
              <MenuItem disabled={isUploadDisabled} onClick={handleUploadClick}>
                <UploadIcon />
                {t("common.uploadFiles")}
              </MenuItem>
              <SharepointImportMenuItem
                disabled={workflowDisabled}
                onSelect={() => setSharepointDialogOpen(true)}
              />
              {canCreateStyledDocument && (
                <MenuItem
                  disabled={workflowDisabled}
                  onClick={() => setStyleDialogOpen(true)}
                >
                  <FilePlus2Icon />
                  {t("styleSets.newDocument")}
                </MenuItem>
              )}
              {canUseTemplate && (
                <MenuItem
                  disabled={workflowDisabled}
                  onClick={() => setTemplateDialogOpen(true)}
                >
                  <LayoutTemplateIcon />
                  {t("templates.newFromTemplate")}
                </MenuItem>
              )}
              <MenuSeparator />
            </>
          )}
          {showTaskOption && (
            <MenuItem
              disabled={isCreationDisabled}
              onClick={() => {
                createTask.mutate(workspaceId);
              }}
            >
              <SquareCheckIcon />
              {t("tasks.newTask")}
            </MenuItem>
          )}
          <MenuItem
            disabled={isCreationDisabled}
            onClick={() => setFolderDialogOpen(true)}
          >
            <FolderPlusIcon />
            {t("workspaces.newFolder")}
          </MenuItem>
        </MenuPopup>
      </Menu>
      {folderDialogOpen && (
        <CreateNamedItemDialog
          maxLength={ENTITY_NAME_MAX_LENGTH}
          onClose={() => setFolderDialogOpen(false)}
          onCreate={handleCreateFolder}
          title={t("workspaces.newFolder")}
        />
      )}
      {canUseTemplate && (
        <NewDocumentFromTemplateDialog
          onOpenChange={setTemplateDialogOpen}
          open={templateDialogOpen}
          parentId={parentId}
          workspaceId={workspaceId}
        />
      )}
      <SharepointImportDialog
        onOpenChange={setSharepointDialogOpen}
        open={sharepointDialogOpen}
        parentId={parentId ?? null}
        workspaceId={workspaceId}
      />
      {canCreateStyledDocument && (
        <StyleSetPickerDialog
          namePlaceholder={t("styleSets.untitledDocument")}
          onCreate={handleCreateDocument}
          onOpenChange={setStyleDialogOpen}
          open={styleDialogOpen}
          title={t("styleSets.newDocument")}
        />
      )}
    </>
  );
};
