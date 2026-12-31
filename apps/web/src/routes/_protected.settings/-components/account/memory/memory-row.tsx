import { useRef, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { MEMORY_CONTENT_MAX_CHARS } from "@stll/api-contract/memory-search";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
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
import { EllipsisIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { Quote } from "@stll/ui/prose";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import { useFormatter } from "@/i18n/formatting-context";
import { MEMORY_KIND_KEYS } from "@/lib/account/memory-kind-keys";
import { useAnalytics } from "@/lib/analytics/provider";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import {
  deleteMemory as deleteMemoryRequest,
  updateMemory as updateMemoryRequest,
  widenMemory as widenMemoryRequest,
} from "@/lib/memory-api";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import { resourceMutation } from "@/lib/workspace-realtime";
import { useMemoryDraft } from "@/routes/_protected.settings/-components/account/memory/memory-drafts";
import { invalidateMemories } from "@/routes/_protected.settings/-queries/memories";
import type { MemoryListItem } from "@/routes/_protected.settings/-queries/memories";

type MemoryRowProps = {
  activeOrganizationId: string;
  canManage: boolean;
  memory: MemoryListItem;
  onSelectedChange?: ((selected: boolean) => void) | undefined;
  selecting?: boolean | undefined;
  selected?: boolean | undefined;
};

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
  selecting = true,
}: MemoryRowProps) => {
  const t = useTranslations("memory");
  const tRoot = useTranslations();
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const format = useFormatter();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { draft: editDraft, write, clear } = useMemoryDraft(memory.id);
  const draft = editDraft?.content ?? memory.content;
  const setDraft = (content: string) => write({ content, kind: memory.kind });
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
      if (variables.content !== undefined) {
        clear();
      }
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

  const confirmRemoval = async (): Promise<"done"> => {
    await deleteMemory.mutateAsync();
    return "done";
  };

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
    updateMemory.mutate({ content: trimmed });
  };

  const [removing, setRemoving] = useState(false);
  const busy =
    updateMemory.isPending || deleteMemory.isPending || widenMemory.isPending;
  const archived = memory.status === "archived";
  const { edit, editorRef } = useEditFocus(() => {
    setDraft(memory.content);
    if (selected) {
      onSelectedChange?.(false);
    }
  });
  const kind = tRoot(MEMORY_KIND_KEYS[memory.kind]);
  const describe = () => {
    const provenance = {
      source: t(MEMORY_SOURCE_KEYS[memory.source]),
      date: format.dateTime(new Date(memory.createdAt), {
        dateStyle: "medium",
      }),
    };
    // A manually added firm or matter memory can come from another member.
    if (memory.source === "user" && memory.scope !== "user") {
      return provenance.date;
    }
    return isConfined && memory.sourceMatters.length > 0
      ? t("provenanceConfined", {
          ...provenance,
          matters: format.list(memory.sourceMatters.map(({ name }) => name)),
        })
      : t("provenance", provenance);
  };

  return (
    <li
      data-slot="memory-row"
      className="group/memory-row flex min-w-0 flex-col py-3"
    >
      {editDraft && canManage && !archived ? (
        <MemoryEditor
          editorRef={editorRef}
          busy={busy}
          kind={kind}
          draft={draft}
          setDraft={setDraft}
          saveEdit={saveEdit}
          cancel={clear}
        />
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          {selecting && canManage && onSelectedChange && (
            <Checkbox
              aria-label={memory.content}
              checked={selected}
              onCheckedChange={onSelectedChange}
            />
          )}
          <div className="min-w-0 flex-1">
            {canManage && !archived ? (
              <Button
                variant="ghost"
                size="inline"
                className="block w-full"
                onClick={edit}
                disabled={busy}
                disabledReason={commonT("saving")}
              >
                <span className="block text-start wrap-anywhere whitespace-pre-wrap">
                  <BidiText>{memory.content}</BidiText>
                </span>
              </Button>
            ) : (
              <p className="wrap-anywhere whitespace-pre-wrap">
                <BidiText>{memory.content}</BidiText>
              </p>
            )}
            <MemoryMetadata
              memory={memory}
              canManage={canManage}
              isConfined={isConfined}
              kind={kind}
              describe={describe}
            />{" "}
          </div>
          {canManage && archived && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              disabledReason={commonT("saving")}
              onClick={() => updateMemory.mutate({ status: "active" })}
            >
              {commonT("restore")}
            </Button>
          )}
          {canManage && (
            <div className="group-focus-within/memory-row:opacity-100 group-hover/memory-row:opacity-100 has-[[aria-expanded=true]]:opacity-100 md:pointer-fine:[@media_not_(any-pointer:coarse)]:opacity-0">
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      aria-label={commonT("actions")}
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      disabledReason={commonT("saving")}
                    />
                  }
                >
                  <EllipsisIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuGroup>
                    <MenuGroupLabel>{describe()}</MenuGroupLabel>
                    {!archived && (
                      <>
                        <MenuItem onClick={edit}>{commonT("edit")}</MenuItem>
                        <MenuItem
                          onClick={() =>
                            updateMemory.mutate({ pinned: !memory.pinned })
                          }
                        >
                          {memory.pinned ? commonT("unpin") : commonT("pin")}
                        </MenuItem>
                        {isConfined && (
                          <MenuItem
                            onClick={() => {
                              setConfirmingContent(memory.content);
                              setIsWidening(true);
                            }}
                          >
                            {t("everywhere.action")}
                          </MenuItem>
                        )}
                        <MenuItem
                          onClick={() =>
                            updateMemory.mutate({ status: "archived" })
                          }
                        >
                          {commonT("archive")}
                        </MenuItem>
                      </>
                    )}
                    {onSelectedChange && !selecting && (
                      <MenuItem onClick={() => onSelectedChange(true)}>
                        {commonT("selectRow", { label: memory.content })}
                      </MenuItem>
                    )}
                  </MenuGroup>
                  <MenuSeparator />
                  <MenuItem
                    variant="destructive"
                    onClick={() => setRemoving(true)}
                  >
                    {t("remove")}
                  </MenuItem>
                </MenuPopup>
              </Menu>
            </div>
          )}
        </div>
      )}
      {canManage && (
        <DestructiveConfirmDialog
          cancelLabel={commonT("cancel")}
          confirmLabel={commonT("delete")}
          confirmation={commonT("delete")}
          description={t("deleteDescription")}
          describeFailure={(error) =>
            describeUserError(error, tErrors("actionFailed"))
          }
          inputLabel={t("deleteConfirmation", {
            confirmation: commonT("delete"),
          })}
          loading={deleteMemory.isPending}
          onConfirm={confirmRemoval}
          onOpenChange={setRemoving}
          open={removing}
          phrase="in-label"
          title={t("deleteTitle")}
        />
      )}
      {canManage && isConfined && !archived && (
        <WidenMemoryDialog
          isWidening={isWidening}
          setIsWidening={setIsWidening}
          confirmingContent={confirmingContent}
          pending={widenMemory.isPending}
          confirm={() => widenMemory.mutate()}
        />
      )}
    </li>
  );
};

// An explicit edit requests focus once. A draft restored by a search has no request.
function useEditFocus(open: () => void) {
  const requested = useRef(false);
  const edit = () => {
    requested.current = true;
    open();
  };
  const editorRef = (element: HTMLTextAreaElement | null) => {
    if (element && requested.current) {
      requested.current = false;
      element.focus();
    }
  };
  return { edit, editorRef };
}

function MemoryEditor({
  editorRef,
  busy,
  kind,
  draft,
  setDraft,
  saveEdit,
  cancel,
}: {
  editorRef: (element: HTMLTextAreaElement | null) => void;
  busy: boolean;
  kind: string;
  draft: string;
  setDraft: (value: string) => void;
  saveEdit: () => void;
  cancel: () => void;
}) {
  const commonT = useTranslations("common");
  const t = useTranslations("memory");
  return (
    <div
      data-memory-edit=""
      className="bg-card has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-ring-soft flex flex-col gap-3 rounded-xl border p-3 has-[textarea:focus-visible]:ring-3"
    >
      <Textarea
        ref={editorRef}
        aria-label={commonT("edit")}
        disabled={busy}
        onChange={(event) => setDraft(event.target.value)}
        maxLength={MEMORY_CONTENT_MAX_CHARS}
        rows={1}
        appearance="composer"
        maxRows={12}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            saveEdit();
          }
          if (event.key === "Escape" && !busy) {
            cancel();
          }
        }}
        value={draft}
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="text-muted-foreground me-auto text-sm">{kind}</span>
        <Button
          disabled={busy}
          disabledReason={commonT("saving")}
          onClick={() => cancel()}
          size="sm"
          variant="ghost"
        >
          {commonT("cancel")}
        </Button>
        <Button
          disabled={draft.trim().length === 0 || busy}
          disabledReason={busy ? commonT("saving") : t("enterMemory")}
          loading={busy}
          onClick={saveEdit}
          size="sm"
        >
          {commonT("save")}
        </Button>
      </div>
    </div>
  );
}

function WidenMemoryDialog({
  isWidening,
  setIsWidening,
  confirmingContent,
  pending,
  confirm,
}: {
  isWidening: boolean;
  setIsWidening: (open: boolean) => void;
  confirmingContent: string;
  pending: boolean;
  confirm: () => void;
}) {
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!pending) {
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
          <Quote variant="confirmation" dir="auto">
            {confirmingContent}
          </Quote>
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose
                render={
                  <Button
                    disabled={pending}
                    disabledReason={commonT("saving")}
                    variant="ghost"
                  />
                }
              >
                {commonT("cancel")}
              </DialogClose>
            }
            main={
              <Button loading={pending} onClick={confirm}>
                {t("everywhere.action")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function MemoryMetadata({
  memory,
  canManage,
  isConfined,
  kind,
  describe,
}: Pick<MemoryRowProps, "memory" | "canManage"> & {
  isConfined: boolean;
  kind: string;
  describe: () => string;
}) {
  const tRoot = useTranslations();
  const details = [
    memory.pinned ? tRoot("navigation.pinned") : null,
    memory.scope !== "user" ? kind : null,
    !canManage || isConfined ? describe() : null,
  ].filter(Boolean);
  return details.length > 0 ? (
    <p className="text-muted-foreground text-sm">{details.join(" · ")}</p>
  ) : null;
}
