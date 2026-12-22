/**
 * Firm-wide document-type taxonomy editor. The list is the single source of
 * truth referenced by playbook scopes (via the stable `key`) and surfaced in
 * the workspace "Document Type" classifier. `key` is derived server-side on
 * create and never changes on rename, so existing playbook scopes never
 * orphan; deleting a type in use is blocked by the API and surfaced here.
 */

import { useState } from "react";

import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { preserveOffsetOnSource } from "@atlaskit/pragmatic-drag-and-drop/utils/preserve-offset-on-source";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  FileTextIcon,
  GripVerticalIcon,
  PlusIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";

import { BlockingForm } from "@/components/blocking-form";
import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { documentTypesOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

import {
  DocumentTypeRowFace,
  DocumentTypeRows,
  DocumentTypesCardPending,
  DocumentTypesCardShell,
} from "./document-types-card.pending";

const DOCUMENT_TYPE_DRAG_TYPE = "stella/document-type";

type DocumentType = {
  id: SafeId<"documentType">;
  key: string;
  label: string;
  sortOrder: number;
};

/** The types in the order they were saved in; one it does not name goes last. */
const inDocumentTypeOrder = <TItem extends { id: SafeId<"documentType"> }>(
  items: readonly TItem[],
  orderedIds: readonly SafeId<"documentType">[],
): TItem[] => {
  const position = new Map(orderedIds.map((id, index) => [id, index]));
  return items.toSorted(
    (left, right) =>
      (position.get(left.id) ?? orderedIds.length) -
      (position.get(right.id) ?? orderedIds.length),
  );
};

export const DocumentTypesCard = () => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();

  const queryClient = useQueryClient();
  const options = documentTypesOptions(activeOrganizationId);
  const settingsQuery = useQuery(options);
  const settingsView = queryView(settingsQuery, {
    isEmpty: (data) => data.items.length === 0,
  });
  const data = settingsView.type === "items" ? settingsView.items : undefined;
  const storedItems = data ? data.items : [];

  const [newLabel, setNewLabel] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<DocumentType | null>(null);
  const createDocumentType = resourceMutation({
    mutation: "createDocumentType",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (label: string, request: IdempotentRequest) =>
      unwrapApiResponse(await api["document-types"].post({ label }, request)),
  });
  const createMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "DocumentTypesCard.createMutation.useSettingsMutation",
    },
    mutationFn: createDocumentType,
    saveOrder: SETTINGS_SAVE_ORDER.documentTypes,
    errorToast: {
      title: t("errors.actionFailed"),
      description: t("errors.actionFailed"),
    },
    onSuccess: () => setNewLabel(""),
  });

  const reorderDocumentTypes = resourceMutation({
    mutation: "reorderDocumentTypes",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (orderedIds: SafeId<"documentType">[]) =>
      unwrapApiResponse(
        await api["document-types"].reorder.post({ orderedIds }),
      ),
  });
  const reorderMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "DocumentTypesCard.reorderMutation.useSettingsMutation",
    },
    mutationFn: reorderDocumentTypes,
    saveOrder: SETTINGS_SAVE_ORDER.documentTypes,
    errorToast: { title: t("errors.actionFailed") },
    // Shown until the refreshed list arrives.
    onSuccess: (_data, orderedIds) => {
      queryClient.setQueryData(options.queryKey, (current) =>
        current === undefined
          ? current
          : {
              ...current,
              items: inDocumentTypeOrder(current.items, orderedIds),
            },
      );
    },
  });

  // The order last submitted shows at once and is what the next move changes.
  // A refusal leaves the stored order, which shows again.
  const items = reorderMutation.isPending
    ? inDocumentTypeOrder(storedItems, reorderMutation.variables)
    : storedItems;

  const deleteDocumentType = resourceMutation({
    mutation: "deleteDocumentType",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (documentTypeId: SafeId<"documentType">) =>
      unwrapApiResponse(
        await api["document-types"]({ documentTypeId }).delete(),
      ),
  });
  const deleteMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "DocumentTypesCard.deleteMutation.useSettingsMutation",
    },
    mutationFn: deleteDocumentType,
    saveOrder: SETTINGS_SAVE_ORDER.documentTypes,
    // Surfaces the API's "in use by N playbook(s)" guard message.
    errorToast: {
      title: t("settings.organization.documentTypes.deleteFailed"),
      description: t("errors.actionFailed"),
    },
    onSuccess: () => setDeleteTarget(null),
  });

  const handleReorder = (
    draggedId: SafeId<"documentType">,
    targetId: SafeId<"documentType">,
  ) => {
    if (draggedId === targetId) {
      return;
    }
    const ids = items.map((item) => item.id);
    const from = ids.indexOf(draggedId);
    const to = ids.indexOf(targetId);
    if (from === -1 || to === -1) {
      return;
    }
    reorderMutation.mutate(ids.toSpliced(from, 1).toSpliced(to, 0, draggedId));
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const current = items.at(index);
    const target = items.at(index + delta);
    if (!current || !target) {
      return;
    }
    handleReorder(current.id, target.id);
  };

  const submitNew = async () => {
    const label = newLabel.trim();
    if (label.length === 0) {
      return;
    }
    await createMutation.mutateAsync(label);
  };

  if (settingsView.type === "pending") {
    return (
      <>
        <div className="sr-only">
          <QueryViewFeedback view={settingsView} />
        </div>
        <DocumentTypesCardPending />
      </>
    );
  }
  if (settingsView.type === "error") {
    return <QueryViewFeedback view={settingsView} />;
  }

  return (
    <DocumentTypesCardShell>
      <QueryViewFeedback view={settingsView} />
      {items.length > 0 ? (
        <DocumentTypeRows>
          {items.map((item, index) => (
            <DocumentTypeRow
              canMoveDown={index < items.length - 1}
              canMoveUp={index > 0}
              key={item.id}
              onMoveDown={() => handleMove(index, 1)}
              onMoveUp={() => handleMove(index, -1)}
              onReorder={handleReorder}
              onRequestDelete={() => setDeleteTarget(item)}
              type={item}
            />
          ))}
        </DocumentTypeRows>
      ) : (
        <div className="bg-muted/30 flex flex-col items-center gap-2 rounded-lg border border-dashed px-6 py-8 text-center">
          <FileTextIcon
            aria-hidden="true"
            className="text-muted-foreground size-8"
          />
          <p className="text-foreground text-sm font-medium">
            {t("settings.organization.documentTypes.empty")}
          </p>
          <p className="text-muted-foreground max-w-md text-xs">
            {t("settings.organization.documentTypes.description")}
          </p>
        </div>
      )}

      <BlockingForm density="compact" layout="inline" onSubmit={submitNew}>
        <Input
          aria-label={t("settings.organization.documentTypes.addPlaceholder")}
          onChange={(event) => setNewLabel(event.target.value)}
          placeholder={t("settings.organization.documentTypes.addPlaceholder")}
          value={newLabel}
        />
        <Button
          disabled={newLabel.trim().length === 0 || createMutation.isPending}
          disabledReason={
            createMutation.isPending
              ? t("common.creating")
              : t("common.enterName")
          }
          type="submit"
        >
          <PlusIcon />
          {t("common.add")}
        </Button>
      </BlockingForm>

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) {
            setDeleteTarget(null);
          }
        }}
        open={deleteTarget !== null}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("common.delete")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("common.deleteConfirmDescription", {
                name: deleteTarget?.label ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button
                  disabled={deleteMutation.isPending}
                  disabledReason={t("common.deleting")}
                  variant="ghost"
                />
              }
            >
              {t("common.cancel")}
            </AlertDialogClose>
            <Button
              disabled={deleteMutation.isPending}
              disabledReason={t("common.deleting")}
              loading={deleteMutation.isPending}
              onClick={() => {
                if (deleteTarget !== null) {
                  deleteMutation.mutate(deleteTarget.id);
                }
              }}
              variant="destructive"
            >
              {t("common.delete")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </DocumentTypesCardShell>
  );
};

type DocumentTypeRowProps = {
  type: DocumentType;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onReorder: (
    draggedId: SafeId<"documentType">,
    targetId: SafeId<"documentType">,
  ) => void;
  onRequestDelete: () => void;
};

export const DocumentTypeRow = ({
  type,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onReorder,
  onRequestDelete,
}: DocumentTypeRowProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [rowRef, setRowRef] = useState<HTMLLIElement | null>(null);
  const [gripRef, setGripRef] = useState<HTMLButtonElement | null>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  // The write can finish before the list refreshes. Only the acknowledged
  // value follows that refresh. A draft belongs to this row until saved or discarded.
  const [savedLabel, setSavedLabel] = useKeyedState(type.label, type.label);
  const [draft, setDraft] = useState<string | null>(null);
  const handleReorder = useLatestCallback(onReorder);

  useExternalSyncEffect(() => {
    if (!rowRef || !gripRef) {
      return undefined;
    }
    return combine(
      draggable({
        element: rowRef,
        dragHandle: gripRef,
        getInitialData: () =>
          withDragAnnouncementData(
            { type: DOCUMENT_TYPE_DRAG_TYPE, id: type.id },
            type.label,
          ),
        onGenerateDragPreview: ({ location, nativeSetDragImage }) => {
          setCustomNativeDragPreview({
            nativeSetDragImage,
            getOffset: preserveOffsetOnSource({
              element: rowRef,
              input: location.current.input,
            }),
            render: ({ container }) => {
              const clone = rowRef.cloneNode(true);
              if (!(clone instanceof HTMLElement)) {
                return;
              }
              clone.style.width = `${rowRef.getBoundingClientRect().width}px`;
              container.append(clone);
            },
          });
        },
      }),
      dropTargetForElements({
        element: rowRef,
        canDrop: ({ source }) =>
          source.data["type"] === DOCUMENT_TYPE_DRAG_TYPE &&
          source.data["id"] !== type.id,
        getData: () =>
          withDropAnnouncementData({}, { type: "reorder", name: type.label }),
        onDragEnter: () => setIsDropTarget(true),
        onDragLeave: () => setIsDropTarget(false),
        onDrop: ({ source }) => {
          setIsDropTarget(false);
          const draggedId = source.data["id"];
          if (typeof draggedId === "string") {
            handleReorder(toSafeId<"documentType">(draggedId), type.id);
          }
        },
      }),
    );
  }, [rowRef, gripRef, type.id, type.label, handleReorder]);

  const renameDocumentType = resourceMutation({
    mutation: "renameDocumentType",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (label: string) =>
      unwrapApiResponse(
        await api["document-types"]({ documentTypeId: type.id }).patch({
          label,
        }),
      ),
  });
  const renameMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "DocumentTypeRow.renameMutation.useSettingsMutation",
    },
    mutationFn: renameDocumentType,
    saveOrder: SETTINGS_SAVE_ORDER.documentTypes,
    errorToast: {
      title: t("errors.actionFailed"),
      description: t("errors.actionFailed"),
    },
    onSuccess: (saved) => {
      setSavedLabel(saved.label);
      setDraft((current) => (current?.trim() === saved.label ? null : current));
    },
  });

  const commitRename = () => {
    if (draft === null || renameMutation.isPending) {
      return;
    }
    const label = draft.trim();
    if (label.length === 0 || label === savedLabel) {
      setDraft(null);
      return;
    }
    renameMutation.mutate(label);
  };

  const rowActions: readonly EntityAction[] = [
    {
      label: t("common.moveUp"),
      icon: <ArrowUpIcon className="size-3.5" />,
      disabled: !canMoveUp,
      onClick: onMoveUp,
    },
    {
      label: t("common.moveDown"),
      icon: <ArrowDownIcon className="size-3.5" />,
      disabled: !canMoveDown,
      onClick: onMoveDown,
    },
    {
      label: t("common.delete"),
      icon: <Trash2Icon className="size-3.5" />,
      variant: "destructive",
      separatorBefore: true,
      onClick: onRequestDelete,
    },
  ];

  return (
    <EntityActions
      actions={rowActions}
      label={t("common.actions")}
      render={<DocumentTypeRowFace dropTarget={isDropTarget} ref={setRowRef} />}
    >
      <Button
        aria-label={t("settings.organization.documentTypes.reorder")}
        className="shrink-0 cursor-grab"
        ref={setGripRef}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <GripVerticalIcon />
      </Button>
      <Input
        aria-label={t("settings.organization.documentTypes.labelAria")}
        className="h-8 flex-1 border-transparent bg-transparent shadow-none"
        onBlur={commitRename}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Escape" &&
            draft !== null &&
            !renameMutation.isPending
          ) {
            event.stopPropagation();
            setDraft(null);
          }
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        aria-invalid={
          renameMutation.isError && draft?.trim() === renameMutation.variables
        }
        readOnly={renameMutation.isPending}
        value={draft ?? savedLabel}
      />
      <EntityActionsButton />
    </EntityActions>
  );
};
