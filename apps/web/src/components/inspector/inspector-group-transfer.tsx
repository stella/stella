import { type ReactNode, type RefObject, useRef } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useKeyedState } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { openEntityFileFieldInInspector } from "@/components/chat/entity-open";
import { planInspectorGroupTransfer } from "@/components/inspector/inspector-group-transfer.logic";
import { getInspectorTabGroupId } from "@/components/inspector/inspector-groups.logic";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useLeftOutNotice } from "@/components/workspaces/copy-to-matter-failures";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { createUuid } from "@/lib/uuid";
import { workspacesRouteOptions } from "@/lib/workspaces/queries";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

type PendingTransfer =
  | {
      groupId: string;
      tabId: string;
      workspaceId: string;
      type: "chat";
    }
  | {
      copiedFile: { entityId: string; fieldId: string | null } | null;
      groupId: string;
      tabId: string;
      workspaceId: string;
      type: "file";
    };

type InspectorGroupTransfer = {
  requestMove: (tabId: string, groupId: string | null) => void;
  dialog: ReactNode;
};

type ChatTransferAction = "add-context" | "group-only";

class InspectorCopyMappingError extends TaggedError(
  "InspectorCopyMappingError",
)<{ message: string }> {}

export const useInspectorGroupTransfer = (
  returnFocus?: RefObject<HTMLElement | null>,
): InspectorGroupTransfer => {
  const t = useTranslations();
  const leftOutNotice = useLeftOutNotice();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const scope = JSON.stringify([activeOrganizationId, userId]);
  const owner = useAsyncOwner(scope);
  const [pending, setPending] = useKeyedState<PendingTransfer | null>(
    scope,
    null,
  );
  const flight = useSingleFlight(owner);
  const targetEntityIdsRef = useRef(new Map<string, string>());
  const dataQuery = useQuery({
    ...workspacesRouteOptions(activeOrganizationId),
    enabled: pending !== null,
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useInspectorGroupTransfer:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  const queryClient = useQueryClient();
  const requestMove = (tabId: string, groupId: string | null) => {
    if (!owner.isCurrent() || flight.isPending()) {
      return;
    }
    const store = useInspectorTabsStore.getState();
    const tab = store.tabs.find((candidate) => candidate.id === tabId);
    if (tab === undefined) {
      return;
    }
    if (getInspectorTabGroupId(store, tab) === groupId) {
      return;
    }

    const plan = planInspectorGroupTransfer(tab, groupId);
    switch (plan.type) {
      case "assign":
        store.setTabGroup(tabId, groupId);
        return;
      case "confirm-chat-context":
        setPending({
          type: "chat",
          tabId,
          groupId: groupId ?? `matter:${plan.workspaceId}`,
          workspaceId: plan.workspaceId,
        });
        return;
      case "confirm-file-copy":
        setPending({
          type: "file",
          copiedFile: null,
          tabId,
          groupId: groupId ?? `matter:${plan.workspaceId}`,
          workspaceId: plan.workspaceId,
        });
        return;
      default:
        plan satisfies never;
        panic("Unhandled Inspector group transfer plan");
    }
  };

  const close = () => {
    if (owner.isCurrent() && !flight.isPending()) {
      setPending(null);
    }
  };

  const assignPending = (action: ChatTransferAction) => {
    if (!owner.isCurrent() || pending?.type !== "chat") {
      return;
    }
    const store = useInspectorTabsStore.getState();
    const tab = store.tabs.find((candidate) => candidate.id === pending.tabId);
    if (tab?.type !== "chat") {
      setPending(null);
      return;
    }
    if (
      action === "add-context" &&
      !tab.contextMatterIds.includes(pending.workspaceId)
    ) {
      store.setChatContext(tab.id, [
        ...tab.contextMatterIds,
        pending.workspaceId,
      ]);
    }
    store.setTabGroup(tab.id, pending.groupId);
    setPending(null);
  };

  const copyAndAssign = async () => {
    if (pending?.type !== "file" || !owner.isCurrent()) {
      return;
    }
    const source = useInspectorTabsStore
      .getState()
      .tabs.find((candidate) => candidate.id === pending.tabId);
    if (source?.type !== "pdf") {
      setPending(null);
      return;
    }

    let copiedFile = pending.copiedFile;
    if (copiedFile === null) {
      // Kept until the copy is answered, so asking again after a lost reply
      // returns the first copy.
      const targetKey = JSON.stringify([source.id, pending.workspaceId]);
      const targetEntityId =
        targetEntityIdsRef.current.get(targetKey) ?? createUuid();
      targetEntityIdsRef.current.set(targetKey, targetEntityId);
      const result = await Result.tryPromise(async () => {
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(source.workspaceId),
        });

        const response = await entitiesApi["copy-to-workspace"].post({
          entityId: toSafeId<"entity">(source.entityId),
          targetWorkspaceId: toSafeId<"workspace">(pending.workspaceId),
          targetParentId: null,
          deleteSource: false,
          sourceFieldId: toSafeId<"field">(source.id),
          targetEntityId: toSafeId<"entity">(targetEntityId),
        });
        return unwrapApiResponse(response);
      });

      if (Result.isError(result)) {
        getAnalytics().captureError(result.error, {
          fingerprintKey: "useInspectorGroupTransfer.copyAndAssign:failure",
          scope: {
            type: "handler",
            handlerId: "useInspectorGroupTransfer.copyAndAssign:failure",
          },
        });
        if (owner.isCurrent()) {
          notifyUserError(result.error, t("errors.actionFailed"));
        }
        return;
      }

      targetEntityIdsRef.current.delete(targetKey);
      const mappedField = result.value.field;
      copiedFile = {
        entityId: result.value.entityId,
        fieldId: mappedField?.fieldId ?? null,
      };
      if (!owner.isCurrent()) {
        return;
      }
      setPending({ ...pending, copiedFile });
      const leftOut = leftOutNotice([result.value]);
      if (leftOut !== undefined) {
        stellaToast.add({
          title: t("workspaces.copyToMatter.copied"),
          description: leftOut,
          type: "success",
        });
      }
      if (mappedField === null) {
        getAnalytics().captureError(
          new InspectorCopyMappingError({
            message: "Copied Inspector file field was not returned",
          }),
          {
            fingerprintKey:
              "useInspectorGroupTransfer.copyAndAssign:InspectorCopyMappingError",
            scope: {
              type: "handler",
              handlerId:
                "useInspectorGroupTransfer.copyAndAssign:InspectorCopyMappingError",
            },
          },
        );
        notifyUserProblem("inspector-transfer", t("errors.actionFailed"));
        return;
      }
      const invalidation = await Result.tryPromise(
        async () =>
          await invalidateChangedEntities({
            queryClient,
            workspaceId: pending.workspaceId,
            entityIds: [result.value.entityId],
          }),
      );
      if (Result.isError(invalidation)) {
        getAnalytics().captureError(invalidation.error, {
          fingerprintKey: "useInspectorGroupTransfer.copyAndAssign:failure-2",
          scope: {
            type: "handler",
            handlerId: "useInspectorGroupTransfer.copyAndAssign:failure-2",
          },
        });
        if (owner.isCurrent()) {
          notifyUserError(invalidation.error, t("errors.actionFailed"));
        }
        return;
      }
    }
    if (copiedFile.fieldId === null) {
      notifyUserProblem("inspector-transfer", t("errors.actionFailed"));
      return;
    }
    const copiedEntityId = copiedFile.entityId;
    const copiedFieldId = copiedFile.fieldId;
    if (!owner.isCurrent()) {
      return;
    }
    const openResult = await Result.tryPromise(async () => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(pending.workspaceId) })
        .entity({ entityId: toSafeId<"entity">(copiedEntityId) })
        .get();
      const copiedEntity = unwrapApiResponse(response);
      if (!owner.isCurrent()) {
        return false;
      }
      return openEntityFileFieldInInspector({
        entityId: copiedEntityId,
        fieldId: copiedFieldId,
        fields: copiedEntity.fields,
        label: copiedEntity.name,
        workspaceId: pending.workspaceId,
      });
    });
    if (Result.isError(openResult)) {
      getAnalytics().captureError(openResult.error, {
        fingerprintKey: "useInspectorGroupTransfer.copyAndAssign:failure-3",
        scope: {
          type: "handler",
          handlerId: "useInspectorGroupTransfer.copyAndAssign:failure-3",
        },
      });
      if (owner.isCurrent()) {
        notifyUserError(openResult.error, t("errors.actionFailed"));
      }
      return;
    }
    if (!owner.isCurrent()) {
      return;
    }
    const opened = openResult.value;
    const copiedTab = useInspectorTabsStore
      .getState()
      .tabs.find(
        (candidate) =>
          candidate.type === "pdf" && candidate.id === copiedFieldId,
      );
    if (!opened || copiedTab?.type !== "pdf") {
      notifyUserProblem("inspector-transfer", t("errors.actionFailed"));
      return;
    }

    useInspectorTabsStore.getState().setTabGroup(copiedTab.id, pending.groupId);
    setPending(null);
  };

  const tab = useInspectorTabsStore((state) =>
    pending
      ? state.tabs.find((candidate) => candidate.id === pending.tabId)
      : undefined,
  );
  const matterName = pending
    ? (data?.workspaces.find(
        (workspace) => workspace.id === pending.workspaceId,
      )?.name ?? t("common.matter"))
    : "";
  const sourceMatterName =
    tab?.type === "pdf"
      ? (data?.workspaces.find((workspace) => workspace.id === tab.workspaceId)
          ?.name ?? t("common.matter"))
      : "";

  const dialog = (
    <Dialog
      key={scope}
      onOpenChange={(open) => {
        if (!open) {
          close();
        }
      }}
      open={pending !== null}
    >
      <DialogPopup className="max-w-lg" finalFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>
            {pending?.type === "chat"
              ? t("inspector.groups.chatMoveTitle")
              : t("inspector.groups.fileMoveTitle")}
          </DialogTitle>
          <DialogDescription>
            {pending?.type === "chat"
              ? t.rich("inspector.groups.chatMoveDescription", {
                  chatName: tab?.label ?? "",
                  matterName,
                  bdi: (chunks) => <bdi>{chunks}</bdi>,
                })
              : t.rich("inspector.groups.fileMoveDescription", {
                  fileName: tab?.type === "pdf" ? tab.fileName : "",
                  matterName,
                  sourceMatterName,
                  bdi: (chunks) => <bdi>{chunks}</bdi>,
                })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <Button
                disabled={flight.pending}
                disabledReason={t("common.saving")}
                onClick={close}
                variant="outline"
              >
                {t("common.cancel")}
              </Button>
            }
            others={[
              pending?.type === "chat" ? (
                <Button
                  key="group-only"
                  onClick={() => assignPending("group-only")}
                  variant="outline"
                >
                  {t("inspector.groups.groupOnly")}
                </Button>
              ) : (
                <Button
                  key="group-only"
                  disabled={flight.pending}
                  disabledReason={t("common.saving")}
                  onClick={() => {
                    if (owner.isCurrent() && pending && !flight.isPending()) {
                      useInspectorTabsStore
                        .getState()
                        .setTabGroup(pending.tabId, pending.groupId);
                      setPending(null);
                    }
                  }}
                  variant="outline"
                >
                  {t("inspector.groups.groupOnly")}
                </Button>
              ),
            ]}
            main={
              pending?.type === "chat" ? (
                <Button onClick={() => assignPending("add-context")}>
                  {t("inspector.groups.addContext")}
                </Button>
              ) : (
                <Button
                  disabled={flight.pending}
                  disabledReason={t("common.saving")}
                  onClick={() => {
                    detached(
                      flight.run(copyAndAssign),
                      "inspector-group-transfer.copy",
                    );
                  }}
                >
                  {t("inspector.groups.copyIntoMatter")}
                </Button>
              )
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return { requestMove, dialog };
};
