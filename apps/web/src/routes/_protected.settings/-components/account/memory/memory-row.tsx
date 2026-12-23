import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { ArchiveRestoreIcon, PinIcon } from "@stll/ui/icons";
import { ItemRow, RowsPanel } from "@stll/ui/rows";
import type { ItemRowProps, RowAction } from "@stll/ui/rows";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import {
  deleteMemory as deleteMemoryRequest,
  updateMemory as updateMemoryRequest,
  widenMemory as widenMemoryRequest,
} from "@/lib/memory-api";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import { resourceMutation } from "@/lib/workspace-realtime";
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
  const [draft, setDraft] = useState(memory.content);
  const [isWidening, setIsWidening] = useState(false);
  // The text as shown when the dialog opened. A change that arrives meanwhile
  // must be refused, not confirmed unread.
  const [confirmingContent, setConfirmingContent] = useState(memory.content);
  // Only the owner's own memory can be confined to matters and then released;
  // matter memory belongs to its matter, and firm memory applies everywhere.
  const isConfined =
    memory.scope === "user" && memory.sourceDataWorkspaceIds.length > 0;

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
    },
  });

  const widenMemory = useMutation({
    mutationFn: resourceMutation({
      mutation: "widenMemory",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () =>
        await widenMemoryRequest({
          content: confirmingContent,
          memoryId: memory.id,
        }),
    }),
    onSuccess: async () => {
      setIsWidening(false);
      await invalidateMemories(queryClient, activeOrganizationId);
      stellaToast.add({ title: t("everywhere.doneToast"), type: "success" });
    },
    onError: async (error: unknown) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryRow.widen:failure",
        scope: { type: "handler", handlerId: "MemoryRow.widen:failure" },
      });
      notifyUserError(error, tErrors("actionFailed"));
      // A refusal can mean the text changed: close, and show what is stored.
      setIsWidening(false);
      await invalidateMemories(queryClient, activeOrganizationId);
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

  const actions = (): ItemRowProps["actions"] => {
    if (!canManage) {
      return undefined;
    }
    const remove = {
      kind: "destructive",
      label: commonT("delete"),
      confirm: {
        cancelLabel: commonT("cancel"),
        confirmLabel: commonT("delete"),
        confirmation: commonT("delete"),
        description: t("deleteDescription"),
        describeFailure: (error) =>
          describeUserError(error, tErrors("actionFailed")),
        inputLabel: t("deleteConfirmation", {
          confirmation: commonT("delete"),
        }),
        title: t("deleteTitle"),
      },
      onConfirm: async () => {
        await deleteMemory.mutateAsync();
        return "done";
      },
    } as const satisfies RowAction;

    if (memory.status === "archived") {
      return [
        {
          kind: "button",
          icon: ArchiveRestoreIcon,
          label: commonT("restore"),
          onPress: () => updateMemory.mutate({ status: "active" }),
        },
        remove,
      ];
    }

    return [
      {
        kind: "menu",
        label: commonT("actions"),
        icon: memory.pinned ? PinIcon : undefined,
        items: [
          {
            label: memory.pinned ? commonT("unpin") : commonT("pin"),
            onSelect: () => updateMemory.mutate({ pinned: !memory.pinned }),
          },
          {
            label: commonT("edit"),
            onSelect: () => {
              setDraft(memory.content);
              setIsEditing((prev) => !prev);
            },
          },
          ...(isConfined
            ? [
                {
                  label: t("everywhere.action"),
                  onSelect: () => {
                    setConfirmingContent(memory.content);
                    setIsWidening(true);
                  },
                },
              ]
            : []),
          {
            label: commonT("archive"),
            onSelect: () => updateMemory.mutate({ status: "archived" }),
          },
        ],
      },
      remove,
    ];
  };

  const describe = () => {
    const provenance = {
      source: t(MEMORY_SOURCE_KEYS[memory.source]),
      date: format.dateTime(new Date(memory.createdAt), {
        dateStyle: "medium",
      }),
    };
    return isConfined && memory.sourceMatters.length > 0
      ? t("provenanceConfined", {
          ...provenance,
          matters: format.list(memory.sourceMatters.map(({ name }) => name)),
        })
      : t("provenance", provenance);
  };

  return (
    <>
      <ItemRow
        selection={
          canManage && onSelectedChange
            ? {
                checked: selected,
                label: memory.content,
                onChange: onSelectedChange,
              }
            : undefined
        }
        actions={actions()}
        badge={tRoot(MEMORY_KIND_KEYS[memory.kind])}
        description={describe()}
        state={
          updateMemory.isPending ||
          deleteMemory.isPending ||
          widenMemory.isPending
            ? { type: "pending" }
            : undefined
        }
        title={memory.content}
      />
      {isEditing ? (
        <RowsPanel>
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
        </RowsPanel>
      ) : null}
      <Dialog
        onOpenChange={(open) => {
          if (!widenMemory.isPending) {
            setIsWidening(open);
          }
        }}
        open={isWidening}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{t("everywhere.title")}</DialogTitle>
            <DialogDescription>{t("everywhere.description")}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <blockquote
              className="border-s-2 ps-3 text-sm whitespace-pre-wrap"
              dir="auto"
            >
              {confirmingContent}
            </blockquote>
          </DialogPanel>
          <DialogFooter>
            <DialogClose
              render={
                <Button
                  disabled={widenMemory.isPending}
                  disabledReason={commonT("saving")}
                  variant="ghost"
                />
              }
            >
              {commonT("cancel")}
            </DialogClose>
            <Button
              loading={widenMemory.isPending}
              onClick={() => widenMemory.mutate()}
            >
              {t("everywhere.action")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
};
