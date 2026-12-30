import { useId, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract/error";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useExternalSyncEffect, useIsMounted } from "@stll/ui/effects";
import { Label } from "@stll/ui/label";

import {
  MatterTargetPicker,
  useResolveMatterTarget,
} from "@/components/matter-target-picker";
import type { MatterTarget } from "@/components/matter-target-picker.logic";
import {
  type CopyToMatterEntity,
  type CopyToMatterFailure,
  getCopyToMatterRootEntities,
  type LinkedItem,
  type MoveMode,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import { useTransferRefusalReason } from "@/components/workspaces/copy-to-matter-failures";
import { useReportTransfer } from "@/components/workspaces/copy-to-matter-report";
import { TaskLinksConfirmation } from "@/components/workspaces/copy-to-matter-task-links";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { type SafeId, toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

type CopyToMatterDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sourceWorkspaceId: string;
  entities: CopyToMatterEntity[];
  /** Preselects a target matter (e.g. when opened from a drag-onto-matter
   *  drop in the sidebar). The user can still change it inside the dialog. */
  initialTargetWorkspaceId?: string | null;
};

type TransferIntent = {
  workspaceId: string;
  items: (CopyToMatterEntity | LinkedItem)[];
  action: MoveMode;
  destination: MatterTarget;
};

/** The items a move left in place until the person accepts losing their links. */
type TaskLinksQuestion = {
  items: LinkedItem[];
  destination: MatterTarget;
  /** Whether other items of the selection have already moved. */
  othersMoved: boolean;
};

export const CopyToMatterDialog = ({
  open,
  onOpenChange,
  sourceWorkspaceId,
  entities,
  initialTargetWorkspaceId,
}: CopyToMatterDialogProps) => (
  <Dialog onOpenChange={() => onOpenChange(false)} open={open}>
    <DialogPopup className="max-w-lg">
      {/* A replacement drop or controlled reopen owns a fresh form even
            if the previous popup hasn't finished its exit animation. */}
      {open && (
        <CopyToMatterForm
          entities={entities}
          initialTargetWorkspaceId={initialTargetWorkspaceId ?? null}
          key={JSON.stringify([
            sourceWorkspaceId,
            initialTargetWorkspaceId,
            entities.map(({ entityId }) => entityId),
          ])}
          onOpenChange={onOpenChange}
          sourceWorkspaceId={sourceWorkspaceId}
        />
      )}
    </DialogPopup>
  </Dialog>
);

type OperationChoiceProps = {
  mode: MoveMode;
  onChange: (mode: MoveMode) => void;
  submitting: boolean;
};

const OperationChoice = ({
  mode,
  onChange,
  submitting,
}: OperationChoiceProps) => {
  const t = useTranslations();
  const operationId = useId();
  return (
    <div aria-labelledby={operationId} className="space-y-2" role="group">
      <Label id={operationId} render={<span />}>
        {t("workspaces.copyToMatter.operation")}
      </Label>
      <div className="flex gap-2">
        <Button
          disabled={submitting}
          disabledReason={t("common.loading")}
          onClick={() => onChange("copy")}
          size="sm"
          variant={mode === "copy" ? "default" : "outline"}
        >
          {t("workspaces.copyToMatter.copyOption")}
        </Button>
        <Button
          disabled={submitting}
          disabledReason={t("common.loading")}
          onClick={() => onChange("move")}
          size="sm"
          variant={mode === "move" ? "default" : "outline"}
        >
          {t("workspaces.copyToMatter.moveOption")}
        </Button>
      </div>
    </div>
  );
};

type CopyToMatterFormProps = Omit<
  CopyToMatterDialogProps,
  "open" | "initialTargetWorkspaceId"
> & {
  initialTargetWorkspaceId: string | null;
};

const TRANSFER_KEY = "copy-to-matter";
const movedSelection = (
  data: unknown,
  transferEntities: readonly CopyToMatterEntity[],
) => {
  if (typeof data !== "object" || data === null || !("moved" in data)) {
    return false;
  }
  const { moved } = data;
  return (
    Array.isArray(moved) &&
    transferEntities.some(
      ({ entityId, ancestorIds }) =>
        moved.includes(entityId) ||
        ancestorIds.some((id) => moved.includes(id)),
    )
  );
};

type TransferredItem = {
  workspaceId: string;
  parentId: string | null;
  entityId: string;
  action: MoveMode;
};

/**
 * One target id per item and destination, kept while this selection is open: a
 * repeat after a lost reply or a partial batch answers with the first copy. A
 * moved item takes none.
 */
const useCopyTargetIds = () => {
  const idsRef = useRef(new Map<string, string>());
  return ({ workspaceId, parentId, entityId, action }: TransferredItem) => {
    if (action === "move") {
      return undefined;
    }
    const key = JSON.stringify([workspaceId, parentId, entityId]);
    const targetEntityId = idsRef.current.get(key) ?? createUuid();
    idsRef.current.set(key, targetEntityId);
    return toSafeId<"entity">(targetEntityId);
  };
};

/**
 * Both the sidebar and row actions can unmount the entire dialog. Track
 * work on the query client so a remount still sees the submitted move.
 */
const useSubmittedTransfers = (
  sourceWorkspaceId: string,
  transferEntities: readonly CopyToMatterEntity[],
) => {
  const queryClient = useQueryClient();
  const mutationKey = [TRANSFER_KEY, sourceWorkspaceId] as const;
  const transfers = useObservedMutationState({
    filters: { mutationKey },
    select: ({ status, data }) => ({ status, data }),
  });
  // Keep the open selection disabled even if the mutation is collected
  // before the reviewer dismisses this replacement dialog.
  const [movedBeforeEviction, setMovedBeforeEviction] = useState(false);
  useExternalSyncEffect(() => {
    const cache = queryClient.getMutationCache();
    return cache.subscribe((event) => {
      if (
        event.type === "removed" &&
        event.mutation.options.mutationKey?.[0] === TRANSFER_KEY &&
        event.mutation.options.mutationKey[1] === sourceWorkspaceId &&
        movedSelection(event.mutation.state.data, transferEntities)
      ) {
        setMovedBeforeEviction(true);
      }
    });
  }, [queryClient, sourceWorkspaceId, transferEntities]);
  return {
    mutationKey,
    transferPending: transfers.some(({ status }) => status === "pending"),
    sourceMoved:
      movedBeforeEviction ||
      transfers.some(({ data }) => movedSelection(data, transferEntities)),
  };
};

type RequestTransferOptions = {
  workspaceId: string;
  item: TransferIntent["items"][number];
  action: MoveMode;
  target: { workspaceId: string; parentId: string | null };
  targetEntityId: SafeId<"entity"> | undefined;
};

const requestTransfer = async ({
  workspaceId,
  item,
  action,
  target,
  targetEntityId,
}: RequestTransferOptions) =>
  await Result.tryPromise(async () => {
    const entitiesApi = api.entities({
      workspaceId: toSafeId<"workspace">(workspaceId),
    });
    const { data, error } = await entitiesApi["copy-to-workspace"].post({
      entityId: toSafeId<"entity">(item.entityId),
      targetWorkspaceId: toSafeId<"workspace">(target.workspaceId),
      targetParentId: target.parentId
        ? toSafeId<"entity">(target.parentId)
        : null,
      deleteSource: action === "move",
      targetEntityId,
      ...("confirmedTaskLinks" in item && {
        confirmedTaskLinks: item.confirmedTaskLinks,
      }),
    });
    return { data, error };
  });

const CopyToMatterForm = ({
  onOpenChange,
  sourceWorkspaceId,
  entities,
  initialTargetWorkspaceId,
}: CopyToMatterFormProps) => {
  const isMounted = useIsMounted();
  // Only the submitting form is frozen. A new opening may prepare a
  // different destination while it waits for the shared submit slot.
  const flight = useSingleFlight();
  const submitting = flight.pending;
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<MoveMode>("copy");
  const [target, setTarget] = useState<MatterTarget | null>(
    initialTargetWorkspaceId
      ? {
          type: "existing",
          workspaceId: initialTargetWorkspaceId,
          parentId: null,
        }
      : null,
  );
  const [question, setQuestion] = useState<TaskLinksQuestion | null>(null);
  const resolveTarget = useResolveMatterTarget();
  const targetIdFor = useCopyTargetIds();
  const refusalReason = useTransferRefusalReason();
  const report = useReportTransfer();

  const transferEntities = getCopyToMatterRootEntities(entities);
  const singleEntity =
    transferEntities.length === 1 ? transferEntities.at(0) : undefined;

  const { mutationKey, transferPending, sourceMoved } = useSubmittedTransfers(
    sourceWorkspaceId,
    transferEntities,
  );
  const busy = submitting || transferPending;

  const handleSubmit = async ({
    workspaceId,
    items,
    action,
    destination,
  }: TransferIntent) => {
    const moved: string[] = [];
    const resolved = await resolveTarget(destination);
    if (Result.isError(resolved)) {
      notifyUserError(resolved.error, t("errors.actionFailed"));
      return { outcome: "refused" as const, moved, linked: null };
    }
    const { workspaceId: targetWorkspaceId, parentId: targetParentId } =
      resolved.value;
    const resolvedDestination = {
      type: "existing",
      workspaceId: targetWorkspaceId,
      parentId: targetParentId,
    } as const satisfies MatterTarget;
    if (destination.type === "pending" && isMounted()) {
      // A staged folder now exists; keep it so a retry after a failed transfer
      // does not create a second one.
      setTarget(resolvedDestination);
    }

    const failures: CopyToMatterFailure[] = [];
    const linkedItems: LinkedItem[] = [];
    const unanswered: CopyToMatterFailure[] = [];
    let firstError: unknown;
    let firstLinkedError: unknown;
    for (const item of items) {
      const { entityId, entityName } = item;
      // One at a time: a partial failure leaves a deterministic prefix
      // transferred, and the run goes on to report every item that stayed.
      const result = await requestTransfer({
        workspaceId,
        item,
        action,
        target: resolved.value,
        targetEntityId: targetIdFor({ ...resolved.value, entityId, action }),
      });

      if (Result.isError(result)) {
        firstError ??= result.error;
        failures.push({
          entityId,
          entityName,
          reason: t("errors.actionFailed"),
        });
        continue;
      }
      const { error } = result.value;
      const taskLinks =
        error?.value && error.value.code !== API_VALIDATION_ERROR_CODE
          ? error.value.taskLinks
          : undefined;
      if (error) {
        const failure = {
          entityId,
          entityName,
          reason: refusalReason(error.value),
        };
        if (taskLinks) {
          firstLinkedError ??= toAPIError(error);
          linkedItems.push({ ...item, confirmedTaskLinks: taskLinks.count });
          unanswered.push(failure);
        } else {
          firstError ??= toAPIError(error);
          failures.push(failure);
        }
      } else if (action === "move") {
        moved.push(entityId);
      }
    }

    // The resource mutation refreshes the source. A partial batch can
    // also have committed items in the other matter.
    await invalidateChangedEntities({
      queryClient,
      workspaceId: targetWorkspaceId,
      entityIds: [],
    });

    // Items that wait for an answer are not reported yet.
    const outcome = report({
      action,
      targetWorkspaceId,
      settledCount: items.length - linkedItems.length,
      failures,
      firstError,
      named: singleEntity !== undefined,
    });
    const linked =
      linkedItems.length > 0
        ? {
            question: { items: linkedItems, destination: resolvedDestination },
            unanswered: {
              action,
              targetWorkspaceId,
              settledCount: linkedItems.length,
              failures: unanswered,
              firstError: firstLinkedError,
              // Shown once this dialog is gone, so nothing else names the item.
              named: false,
            },
          }
        : null;
    return { outcome, moved, linked };
  };

  const transfer = useResourceMutation({
    resource: { mutation: "transferEntities" },
    mutationKey,
    mutationFn: handleSubmit,
    // Never replay a partially completed batch after a reconnect.
    networkMode: "always",
    retry: false,
  });
  const send = async (intent: TransferIntent, othersMoved: boolean) => {
    // A different form may have submitted or finished before its cache
    // notification reaches this render.
    const current = queryClient.getMutationCache().findAll({ mutationKey });
    if (
      current.some(
        ({ state }) =>
          state.status === "pending" ||
          movedSelection(state.data, intent.items),
      )
    ) {
      return;
    }
    await flight.run(async () => {
      const { outcome, linked } = await transfer.mutateAsync(intent);
      if (!isMounted()) {
        if (linked !== null) {
          // With the dialog gone nobody can be asked.
          report(linked.unanswered);
        }
        return;
      }
      const anyMoved = othersMoved || outcome === "transferred";
      if (linked !== null) {
        setQuestion({ ...linked.question, othersMoved: anyMoved });
      } else if (anyMoved) {
        onOpenChange(false);
      }
    });
  };
  const submit = async () => {
    if (!target || sourceMoved || transferEntities.length === 0) {
      return;
    }
    await send(
      {
        workspaceId: sourceWorkspaceId,
        items: transferEntities,
        action: mode,
        destination: target,
      },
      false,
    );
  };

  const disabledReason = () => {
    if (sourceMoved) {
      return t("workspaces.copyToMatter.sourceChanged");
    }
    return busy ? t("common.loading") : t("common.selectAMatter");
  };
  return (
    <>
      <DialogFormState
        submitting={submitting}
        dirty={
          mode !== "copy" ||
          (initialTargetWorkspaceId
            ? target?.type !== "existing" ||
              target.workspaceId !== initialTargetWorkspaceId ||
              target.parentId !== null
            : target !== null)
        }
        onDiscard={() => {
          setMode("copy");
          setTarget(
            initialTargetWorkspaceId
              ? {
                  type: "existing",
                  workspaceId: initialTargetWorkspaceId,
                  parentId: null,
                }
              : null,
          );
        }}
      />
      <DialogHeader>
        <DialogTitle>{t("workspaces.copyToMatter.title")}</DialogTitle>
        <DialogDescription>
          {singleEntity
            ? t("workspaces.copyToMatter.description", {
                name: singleEntity.entityName,
              })
            : t("workspaces.copyToMatter.descriptionCount", {
                count: transferEntities.length,
              })}
        </DialogDescription>
      </DialogHeader>

      <DialogPanel className="space-y-4" inert={submitting}>
        <OperationChoice
          mode={mode}
          onChange={setMode}
          submitting={submitting}
        />

        <MatterTargetPicker
          excludeWorkspaceId={sourceWorkspaceId}
          onChange={(next) => {
            if (!submitting) {
              setTarget(next);
            }
          }}
          value={target}
        />
      </DialogPanel>

      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={submitting}
              disabledReason={t("common.loading")}
              onClick={() => onOpenChange(false)}
              variant="outline"
            >
              {t("common.cancel")}
            </Button>
          }
          main={
            <Button
              disabled={
                !target || busy || sourceMoved || transferEntities.length === 0
              }
              disabledReason={disabledReason()}
              onClick={() => {
                detached(submit(), "copy-to-matter-dialog.submit");
              }}
            >
              {t(transferLabel(busy, mode))}
            </Button>
          }
        />
      </DialogFooter>
      {question !== null && (
        <TaskLinksConfirmation
          items={question.items}
          named={singleEntity !== undefined}
          onCancel={() => {
            setQuestion(null);
            if (question.othersMoved) {
              onOpenChange(false);
            }
          }}
          onConfirm={() => {
            const { items, destination, othersMoved } = question;
            setQuestion(null);
            detached(
              send(
                {
                  workspaceId: sourceWorkspaceId,
                  items,
                  action: "move",
                  destination,
                },
                othersMoved,
              ),
              "copy-to-matter-dialog.confirm-task-links",
            );
          }}
        />
      )}
    </>
  );
};

const transferLabel = (busy: boolean, mode: MoveMode) => {
  if (busy) {
    return "common.loading";
  }
  return mode === "copy" ? "common.copy" : "workspaces.copyToMatter.moveButton";
};
