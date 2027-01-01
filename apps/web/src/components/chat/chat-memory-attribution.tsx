import { useState } from "react";

import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { Textarea } from "@stll/ui/textarea";

import { extractMessageMemoryReferences } from "@/components/chat/chat-memory-attribution.logic";
import type { ChatMemoryAttributionRef } from "@/components/chat/chat-memory-attribution.logic";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools-types";
import { usePermissions } from "@/hooks/use-permissions";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import {
  deleteMemory,
  fetchMemoryById,
  invalidateMemories,
  updateMemory,
} from "@/lib/memory-api";
import type { MemoryScope } from "@/lib/memory-api";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const memoryAttributionKeys = {
  detail: (userId: string, memoryId: string) =>
    ["memory-attribution", userId, memoryId] as const,
};

export const memoryAttributionOptions = (userId: string, memoryId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: memoryAttributionKeys.detail(userId, memoryId),
      queryFn: async ({ signal }) =>
        await fetchMemoryById(memoryId, { signal }),
      retry: false,
      staleTime: 0,
    }),
    {
      resources: [RESOURCE_TYPE.AI_MEMORY],
      scope: { type: "user", userId },
    },
  );

const SCOPE_TAB_KEY = {
  organization: "settings.menu.yourFirm",
  user: "common.you",
  workspace: "common.matter",
} as const satisfies Record<
  MemoryScope,
  "settings.menu.yourFirm" | "common.you" | "common.matter"
>;

type ChatMemoryAttributionProps = {
  message: ChatUIMessage;
};

export const ChatMemoryAttribution = ({
  message,
}: ChatMemoryAttributionProps) => {
  const t = useTranslations("chat.memoryAttribution");
  const [open, setOpen] = useState(false);
  const references = extractMessageMemoryReferences(message.parts);

  if (references.length === 0) {
    return null;
  }

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button size="xs" variant="ghost">
            {t("trigger", { count: String(references.length) })}
          </Button>
        }
      />
      <PopoverPopup align="start" className="w-80">
        <div className="space-y-3">
          <p className="text-xs font-medium">{t("title")}</p>
          {open ? (
            <div className="space-y-2.5">
              {references.map((reference) => (
                <MemoryAttributionItem
                  key={reference.memoryId}
                  reference={reference}
                />
              ))}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
};

type MemoryAttributionItemProps = {
  reference: ChatMemoryAttributionRef;
};

export const MemoryAttributionItem = ({
  reference,
}: MemoryAttributionItemProps) => {
  const t = useTranslations("chat.memoryAttribution");
  const rootT = useTranslations();
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const analytics = useAnalytics();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canUpdateFirmMemory = usePermissions({ firmMemory: ["update"] });
  const canUpdateWorkspaceMemory = usePermissions({ workspace: ["update"] });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [confirmForgetOpen, setConfirmForgetOpen] = useState(false);

  const query = useQuery(memoryAttributionOptions(userId, reference.memoryId));

  const editMutation = useMutation({
    mutationFn: resourceMutation({
      mutation: "updateMemory",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (content: string) =>
        await updateMemory({ memoryId: reference.memoryId, body: { content } }),
    }),
    onSuccess: async () => {
      setEditing(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: memoryAttributionKeys.detail(userId, reference.memoryId),
        }),
        invalidateMemories(queryClient, activeOrganizationId),
      ]);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryAttributionItem:edit",
        scope: { type: "handler", handlerId: "MemoryAttributionItem:edit" },
      });
      notifyUserError(error, tErrors("actionFailed"));
    },
  });

  const forgetMutation = useMutation({
    mutationFn: resourceMutation({
      mutation: "deleteMemory",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () => await deleteMemory(reference.memoryId),
    }),
    onSuccess: async () => {
      setEditing(false);
      setConfirmForgetOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: memoryAttributionKeys.detail(userId, reference.memoryId),
        }),
        invalidateMemories(queryClient, activeOrganizationId),
      ]);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryAttributionItem:delete",
        scope: { type: "handler", handlerId: "MemoryAttributionItem:delete" },
      });
    },
  });

  if (query.isPending) {
    return (
      <div className="rounded-md border p-2.5 text-xs">
        <span className="text-muted-foreground">{commonT("loading")}</span>
      </div>
    );
  }

  if (query.isError) {
    return (
      <div className="rounded-md border p-2.5 text-xs">
        <span className="text-muted-foreground">{t("unavailable")}</span>
      </div>
    );
  }

  const memory = query.data;
  const canManage =
    memory.scope === "user" ||
    (memory.scope === "organization" && canUpdateFirmMemory) ||
    (memory.scope === "workspace" && canUpdateWorkspaceMemory);

  const scopeLabel = rootT(SCOPE_TAB_KEY[memory.scope]);

  return (
    <div className="space-y-2 rounded-md border p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge size="sm" tone="neutral">
          {reference.role === "saved" ? commonT("saved") : t("referenced")}
        </Badge>
        <Badge size="sm" tone="media">
          {scopeLabel}
        </Badge>
      </div>
      {editing ? (
        <div className="space-y-2">
          <Textarea
            aria-label={commonT("edit")}
            disabled={editMutation.isPending}
            onChange={(event) => setDraft(event.target.value)}
            rows={3}
            value={draft}
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              disabled={editMutation.isPending}
              disabledReason={commonT("loading")}
              onClick={() => setEditing(false)}
              size="xs"
              variant="ghost"
            >
              {commonT("cancel")}
            </Button>
            <Button
              disabled={editMutation.isPending || draft.trim().length === 0}
              disabledReason={commonT("loading")}
              onClick={() => editMutation.mutate(draft.trim())}
              size="xs"
            >
              {commonT("save")}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="text-xs leading-relaxed whitespace-pre-wrap">
            {memory.content}
          </p>
          {canManage ? (
            <div className="flex items-center justify-end gap-1.5">
              <Button
                onClick={() => {
                  setDraft(memory.content);
                  setEditing(true);
                }}
                size="xs"
                variant="ghost"
              >
                {commonT("edit")}
              </Button>
              <Button
                disabled={forgetMutation.isPending}
                disabledReason={commonT("loading")}
                onClick={() => setConfirmForgetOpen(true)}
                size="xs"
                variant="ghost"
              >
                {t("forget")}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <DestructiveConfirmDialog
        cancelLabel={commonT("cancel")}
        confirmLabel={commonT("delete")}
        confirmation={commonT("delete")}
        description={rootT("memory.deleteDescription")}
        describeFailure={(error) =>
          describeUserError(error, tErrors("actionFailed"))
        }
        inputLabel={rootT("memory.deleteConfirmation", {
          confirmation: commonT("delete"),
        })}
        loading={forgetMutation.isPending}
        onConfirm={async () => {
          await forgetMutation.mutateAsync();
          return "done";
        }}
        onOpenChange={setConfirmForgetOpen}
        open={confirmForgetOpen}
        phrase="in-label"
        title={rootT("memory.deleteTitle")}
      />
    </div>
  );
};
