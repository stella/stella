import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  PencilIcon,
  PinIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  deleteMemory as deleteMemoryRequest,
  updateMemory as updateMemoryRequest,
} from "@/lib/memory-api";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  MEMORY_KIND_CHIP_CLASS,
  MEMORY_ROW_CLASS,
} from "@/routes/_protected.settings/-components/account/memory/memory-row.pending";
import { invalidateMemories } from "@/routes/_protected.settings/-queries/memories";
import type { MemoryListItem } from "@/routes/_protected.settings/-queries/memories";

type MemoryRowProps = {
  activeOrganizationId: string;
  canManage: boolean;
  memory: MemoryListItem;
  onSelectedChange?: ((selected: boolean) => void) | undefined;
  selected?: boolean | undefined;
};

const MEMORY_KIND_KEYS = {
  preference: "memory.kinds.preference",
  instruction: "memory.kinds.instruction",
  fact: "common.fact",
  decision: "memory.kinds.decision",
  relationship: "memory.kinds.relationship",
} as const satisfies Record<MemoryListItem["kind"], TranslationKey>;

const MEMORY_SOURCE_KEYS = {
  user: "sources.user",
  tool: "sources.tool",
  extracted: "sources.extracted",
} as const satisfies Record<MemoryListItem["source"], string>;

export const MemoryRow = ({
  activeOrganizationId,
  canManage,
  memory,
  onSelectedChange,
  selected = false,
}: MemoryRowProps) => {
  const t = useTranslations("memory");
  const tRoot = useTranslations();
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const format = useFormatter();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const [isEditing, setIsEditing] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [draft, setDraft] = useState(memory.content);

  const runUpdateMemory = resourceMutation({
    mutation: "updateMemory",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (
      body: NonEmptyPatch<{
        content: string;
        pinned: boolean;
        status: "active" | "archived";
      }>,
    ) => await updateMemoryRequest({ body, memoryId: memory.id }),
  });

  const updateMemory = useMutation({
    mutationFn: runUpdateMemory,
    onSuccess: async (_data, variables) => {
      await invalidateMemories(queryClient, activeOrganizationId);
      if (variables.status === "archived") {
        stellaToast.add({ title: t("archivedToast"), type: "success" });
      }
      if (variables.status === "active") {
        stellaToast.add({ title: t("restoredToast"), type: "success" });
      }
    },
    onError: (error: unknown) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryRow:failure",
        scope: { type: "handler", handlerId: "MemoryRow:failure" },
      });
      notifyUserError(error, tErrors("actionFailed"));
    },
  });

  const deleteMemory = useMutation({
    mutationFn: resourceMutation({
      mutation: "deleteMemory",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () => await deleteMemoryRequest(memory.id),
    }),
    onSuccess: async () => {
      await invalidateMemories(queryClient, activeOrganizationId);
      stellaToast.add({ title: t("deletedToast"), type: "success" });
    },
    onError: (error: unknown) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryRow.delete:failure",
        scope: { type: "handler", handlerId: "MemoryRow.delete:failure" },
      });
      notifyUserError(error, tErrors("actionFailed"));
    },
  });

  const saveEdit = () => {
    const trimmed = draft.trim();
    if (trimmed.length === 0) {
      return;
    }
    updateMemory.mutate(
      { content: trimmed },
      { onSuccess: () => setIsEditing(false) },
    );
  };

  return (
    <div className={MEMORY_ROW_CLASS}>
      <DestructiveConfirmDialog
        cancelLabel={commonT("cancel")}
        confirmLabel={commonT("delete")}
        confirmation={commonT("delete")}
        description={t("deleteDescription")}
        inputLabel={t("deleteConfirmation", {
          confirmation: commonT("delete"),
        })}
        loading={deleteMemory.isPending}
        onConfirm={() => {
          deleteMemory.mutate();
        }}
        onOpenChange={setDeleteDialogOpen}
        open={deleteDialogOpen}
        title={t("deleteTitle")}
      />
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          {canManage && onSelectedChange ? (
            <Checkbox
              aria-label={memory.content}
              checked={selected}
              onCheckedChange={onSelectedChange}
            />
          ) : null}
          <span className={MEMORY_KIND_CHIP_CLASS}>
            {tRoot(MEMORY_KIND_KEYS[memory.kind])}
          </span>
        </div>
        <MemoryActions
          canManage={canManage}
          isPending={updateMemory.isPending || deleteMemory.isPending}
          memory={memory}
          onArchive={() => updateMemory.mutate({ status: "archived" })}
          onDelete={() => setDeleteDialogOpen(true)}
          onEdit={() => {
            setDraft(memory.content);
            setIsEditing((prev) => !prev);
          }}
          onPin={() => updateMemory.mutate({ pinned: !memory.pinned })}
          onRestore={() => updateMemory.mutate({ status: "active" })}
        />
      </div>

      {isEditing ? (
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={commonT("edit")}
            disabled={updateMemory.isPending}
            onChange={(event) => setDraft(event.target.value)}
            size="sm"
            value={draft}
          />
          <div className="flex justify-end gap-2">
            <Button
              disabled={updateMemory.isPending}
              disabledReason={commonT("saving")}
              onClick={() => setIsEditing(false)}
              size="sm"
              variant="ghost"
            >
              {commonT("cancel")}
            </Button>
            <Button
              disabled={draft.trim().length === 0 || updateMemory.isPending}
              disabledReason={
                updateMemory.isPending ? commonT("saving") : t("enterMemory")
              }
              loading={updateMemory.isPending}
              onClick={saveEdit}
              size="sm"
            >
              {commonT("save")}
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-sm whitespace-pre-wrap">{memory.content}</p>
      )}

      <p className="text-muted-foreground text-xs">
        {t("provenance", {
          source: t(MEMORY_SOURCE_KEYS[memory.source]),
          date: format.dateTime(new Date(memory.createdAt), {
            dateStyle: "medium",
          }),
        })}
      </p>
    </div>
  );
};

type MemoryActionsProps = {
  canManage: boolean;
  isPending: boolean;
  memory: MemoryListItem;
  onArchive: () => void;
  onDelete: () => void;
  onEdit: () => void;
  onPin: () => void;
  onRestore: () => void;
};

const MemoryActions = ({
  canManage,
  isPending,
  memory,
  onArchive,
  onDelete,
  onEdit,
  onPin,
  onRestore,
}: MemoryActionsProps) => {
  const commonT = useTranslations("common");

  if (!canManage) {
    return null;
  }
  const deleteAction = (
    <Button
      aria-label={commonT("delete")}
      disabled={isPending}
      disabledReason={commonT("deleting")}
      onClick={onDelete}
      size="icon-sm"
      variant="ghost"
    >
      <Trash2Icon className="size-4" />
    </Button>
  );
  if (memory.status === "archived" || memory.status === "stale") {
    return (
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          disabled={isPending}
          disabledReason={commonT("restoring")}
          onClick={onRestore}
          size="sm"
          variant="ghost"
        >
          <ArchiveRestoreIcon className="size-4" />
          {commonT("restore")}
        </Button>
        {deleteAction}
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <Button
        aria-label={memory.pinned ? commonT("unpin") : commonT("pin")}
        aria-pressed={memory.pinned}
        disabled={isPending}
        disabledReason={commonT("saving")}
        onClick={onPin}
        size="icon-sm"
        variant="ghost"
      >
        <PinIcon className={cn("size-4", memory.pinned && "fill-current")} />
      </Button>
      <Button
        aria-label={commonT("edit")}
        disabled={isPending}
        disabledReason={commonT("saving")}
        onClick={onEdit}
        size="icon-sm"
        variant="ghost"
      >
        <PencilIcon className="size-4" />
      </Button>
      <Button
        aria-label={commonT("archive")}
        disabled={isPending}
        disabledReason={commonT("saving")}
        onClick={onArchive}
        size="icon-sm"
        variant="ghost"
      >
        <ArchiveIcon className="size-4" />
      </Button>
      {deleteAction}
    </div>
  );
};
