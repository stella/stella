/**
 * Firm-wide document-type taxonomy editor. The list is the single source of
 * truth referenced by playbook scopes (via the stable `key`) and surfaced in
 * the workspace "Document Type" classifier. `key` is derived server-side on
 * create and never changes on rename, so existing playbook scopes never
 * orphan; deleting a type in use is blocked by the API and surfaced here.
 */

import { useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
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
import { DecisionBar } from "@stll/ui/decision-bar";
import { useKeyedState } from "@stll/ui/effects";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ReorderHandle, ReorderList } from "@stll/ui/reorder-handle";
import { SettingsRow } from "@stll/ui/settings";

import { BlockingForm } from "@/components/blocking-form";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useUnsavedField } from "@/hooks/use-unsaved-field";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isVersionConflict, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { documentTypesOptions } from "@/lib/knowledge/queries";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import type { SafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

import {
  DocumentTypeRowFace,
  DocumentTypesCardPending,
  DocumentTypesCardShell,
} from "./document-types-card.pending";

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

type DocumentTypeMove = {
  observed: SafeId<"documentType">[];
  queued: boolean;
  draggedId: SafeId<"documentType">;
  targetId: SafeId<"documentType">;
  after: boolean;
};

// Reapply the insertion beside its target, not a stale index or a failed
// predecessor's permutation. Membership changes still face the server check.
const applyDocumentTypeMove = (
  ids: SafeId<"documentType">[],
  move: DocumentTypeMove,
) => {
  const from = ids.indexOf(move.draggedId);
  const to = ids.indexOf(move.targetId);
  // A refused predecessor may already leave the row on the requested side.
  // Never turn a downward gesture into an upward move, or vice versa.
  const downward = from < to;
  if (from === -1 || to === -1 || downward !== move.after) {
    return ids;
  }
  return ids.toSpliced(from, 1).toSpliced(to, 0, move.draggedId);
};

// Restart from what the person saw when starting a batch or when another
// order became visible. A background read returning the same list while
// a save is in flight must not erase that save from the queue's base.
const createOrderQueue = () => {
  let confirmed: SafeId<"documentType">[] = [];
  let lastObserved: string | undefined;
  return (move: DocumentTypeMove) => {
    const observed = move.observed.join(",");
    if (!move.queued || lastObserved !== observed) {
      confirmed = move.observed;
      lastObserved = observed;
    }
    const orderedIds = applyDocumentTypeMove(confirmed, move);
    if (orderedIds === confirmed) {
      return null;
    }
    return {
      previous: confirmed,
      orderedIds,
      confirm: () => {
        confirmed = orderedIds;
      },
    };
  };
};

const projectDocumentTypes = (
  storedItems: DocumentType[],
  moves: readonly DocumentTypeMove[],
) => {
  // Replay only unsettled gestures over the saved rows. A refusal removes
  // its own effect even while a later request is still in flight.
  const observed = storedItems.map((item) => item.id);
  let projected = observed;
  for (const move of moves) {
    projected = applyDocumentTypeMove(projected, move);
  }
  const items =
    projected === observed
      ? storedItems
      : inDocumentTypeOrder(storedItems, projected);

  // The screen reader label only names positions confirmed by the server.
  const savedPositions = new Map(
    storedItems.map((item, index) => [item.id, index]),
  );
  return { observed, items, savedPositions };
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
      title: t("settings.organization.documentTypes.addFailed"),
    },
    onSuccess: () => setNewLabel(""),
  });

  const revision = () =>
    queryClient.getQueryState(options.queryKey)?.dataUpdateCount ?? 0;
  const [prepareOrder] = useKeyedState(activeOrganizationId, createOrderQueue);
  const [moves, setMoves] = useKeyedState<DocumentTypeMove[]>(
    activeOrganizationId,
    [],
  );
  const settleMove = (move: DocumentTypeMove) =>
    setMoves((current) => current.filter((entry) => entry !== move));
  const [confirmedMove, setConfirmedMove] = useKeyedState<{
    itemId: string;
  } | null>(activeOrganizationId, null);
  const reorderDocumentTypes = resourceMutation({
    mutation: "reorderDocumentTypes",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (move: DocumentTypeMove) => {
      const started = revision();
      const order = prepareOrder(move);
      if (!order) {
        return null;
      }
      const { previous, orderedIds } = order;
      unwrapApiResponse(
        await api["document-types"].reorder.post({
          expectedOrder: previous.join(","),
          orderedIds,
        }),
      );
      order.confirm();
      return { previous, orderedIds, started };
    },
  });
  const reorderMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "DocumentTypesCard.reorderMutation.useSettingsMutation",
    },
    mutationFn: reorderDocumentTypes,
    saveOrder: SETTINGS_SAVE_ORDER.documentTypes,
    onError: (error, move) => {
      settleMove(move);
      if (!isVersionConflict(error)) {
        notifyUserError(
          error,
          t("settings.organization.documentTypes.orderFailed"),
        );
        return;
      }
      notifyUserProblem(
        "reported",
        t("settings.organization.documentTypes.orderChanged"),
      );
      detached(
        queryClient.invalidateQueries(options),
        "document-types.refresh-order",
      );
    },
    onSuccess: (saved, move) => {
      settleMove(move);
      if (!saved) {
        return;
      }
      const current = queryClient.getQueryData(options.queryKey);
      if (!current) {
        return;
      }
      const ids = current.items.map((item) => item.id);
      if (
        revision() === saved.started &&
        ids.join(",") === saved.previous.join(",")
      ) {
        queryClient.setQueryData(options.queryKey, {
          ...current,
          items: inDocumentTypeOrder(current.items, saved.orderedIds),
        });
      } else {
        // A refresh beat the response. A newly inserted row can coexist
        // with the saved order, but a different order supersedes it.
        const existing = new Set(ids);
        const savedSet = new Set(saved.orderedIds);
        if (
          !existing.has(move.draggedId) ||
          ids.filter((id) => savedSet.has(id)).join(",") !==
            saved.orderedIds.filter((id) => existing.has(id)).join(",")
        ) {
          return;
        }
      }
      setConfirmedMove({ itemId: move.draggedId });
    },
  });

  const { observed, items, savedPositions } = projectDocumentTypes(
    storedItems,
    moves,
  );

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
    const move = {
      observed,
      queued: moves.length > 0,
      draggedId,
      targetId,
      after: from < to,
    };
    setMoves((current) => [...current, move]);
    reorderMutation.mutate(move);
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

  const adding = newLabel.trim().length > 0 || createMutation.isPending;

  return (
    <>
      <QueryViewFeedback view={settingsView} />
      <DocumentTypesCardShell
        addForm={
          <BlockingForm density="compact" layout="inline" onSubmit={submitNew}>
            <Input
              aria-label={t(
                "settings.organization.documentTypes.addPlaceholder",
              )}
              onChange={(event) => setNewLabel(event.target.value)}
              placeholder={t(
                "settings.organization.documentTypes.addPlaceholder",
              )}
              value={newLabel}
            />
            {adding && (
              <Button
                disabled={createMutation.isPending}
                disabledReason={t("common.creating")}
                type="submit"
              >
                <PlusIcon />
                {t("common.add")}
              </Button>
            )}
          </BlockingForm>
        }
      >
        {items.length > 0 ? (
          <ReorderList
            confirmedMove={confirmedMove}
            itemIds={items.map((item) => item.id)}
            onMove={(from, to) => {
              const source = items.at(from);
              const target = items.at(to);
              if (source && target) {
                handleReorder(source.id, target.id);
              }
            }}
            moveUpLabel={t("common.moveUp")}
            moveDownLabel={t("common.moveDown")}
          >
            {items.map((item, index) => (
              <DocumentTypeRow
                index={savedPositions.get(item.id) ?? index}
                total={items.length}
                key={item.id}
                onRequestDelete={() => setDeleteTarget(item)}
                type={item}
              />
            ))}
          </ReorderList>
        ) : (
          <SettingsRow title={t("settings.organization.documentTypes.empty")} />
        )}
      </DocumentTypesCardShell>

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
          <DeleteDocumentTypeFooter
            pending={deleteMutation.isPending}
            onConfirm={() => {
              if (deleteTarget !== null) {
                deleteMutation.mutate(deleteTarget.id);
              }
            }}
          />
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
};

type DocumentTypeRowProps = {
  type: DocumentType;
  index: number;
  total: number;
  onRequestDelete: () => void;
};

export const DocumentTypeRow = ({
  type,
  index,
  total,
  onRequestDelete,
}: DocumentTypeRowProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const rowRef = useRef<HTMLLIElement>(null);
  const format = useFormatter();
  // The write can finish before the list refreshes. Only the acknowledged
  // value follows that refresh. A draft belongs to this row until saved or discarded.
  const [savedLabel, setSavedLabel] = useKeyedState(type.label, type.label);
  const [draft, setDraft] = useState<string | null>(null);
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
      title: t("settings.organization.documentTypes.renameFailed"),
    },
    onSuccess: (saved) => {
      setSavedLabel(saved.label);
      setDraft((current) => (current?.trim() === saved.label ? null : current));
    },
  });

  const label = draft?.trim() ?? "";
  const isRenamed = label !== "" && label !== savedLabel;
  const trackRename = useUnsavedField(isRenamed ? label : null);

  const commitRename = () => {
    if (draft === null || renameMutation.isPending) {
      return;
    }
    if (!isRenamed) {
      setDraft(null);
      return;
    }
    // The mutation says why a name was not stored.
    const save = async () =>
      Result.isOk(
        await Result.tryPromise(
          async () => await renameMutation.mutateAsync(label),
        ),
      );
    detached(trackRename(save), "document-types-card.rename");
  };

  const invalid =
    renameMutation.isError && draft?.trim() === renameMutation.variables;
  const positionLabel = t("common.dragAndDrop.movedToPosition", {
    itemName: type.label,
    position: format.number(index + 1),
    total: format.number(total),
  });
  const rowActions: readonly EntityAction[] = [
    {
      label: t("common.delete"),
      icon: <Trash2Icon className="size-3.5" />,
      variant: "destructive",
      onClick: onRequestDelete,
    },
  ];

  return (
    <EntityActions
      actions={rowActions}
      label={t("common.actions")}
      render={<DocumentTypeRowFace ref={rowRef} />}
    >
      <ReorderHandle
        itemId={type.id}
        rowRef={rowRef}
        label={`${t("settings.organization.documentTypes.reorder")} · ${positionLabel}`}
        positionLabel={positionLabel}
      />
      <Input
        aria-label={t("settings.organization.documentTypes.labelAria")}
        className="h-8 min-w-0 flex-1 text-sm"
        inline={!invalid}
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
        aria-invalid={invalid}
        readOnly={renameMutation.isPending}
        value={draft ?? savedLabel}
      />
      <EntityActionsButton />
    </EntityActions>
  );
};

const DeleteDocumentTypeFooter = ({
  pending,
  onConfirm,
}: {
  pending: boolean;
  onConfirm: () => void;
}) => {
  const t = useTranslations();
  return (
    <AlertDialogFooter>
      <DecisionBar
        footer
        cancel={
          <AlertDialogClose
            render={
              <Button
                disabled={pending}
                disabledReason={t("common.deleting")}
                variant="outline"
              />
            }
          >
            {t("common.cancel")}
          </AlertDialogClose>
        }
        main={
          <Button
            disabled={pending}
            disabledReason={t("common.deleting")}
            loading={pending}
            onClick={onConfirm}
            variant="destructive"
          >
            {t("common.delete")}
          </Button>
        }
      />
    </AlertDialogFooter>
  );
};
