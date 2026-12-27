import { useId, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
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
import { stellaToast } from "@stll/ui/toast";

import { useShowMoreLabel } from "@/components/capped-items";
import {
  MatterTargetPicker,
  useResolveMatterTarget,
} from "@/components/matter-target-picker";
import type { MatterTarget } from "@/components/matter-target-picker.logic";
import {
  type CopyToMatterEntity,
  type CopyToMatterFailure,
  getCopyToMatterRootEntities,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import {
  TransferFailures,
  useTransferRefusalReason,
} from "@/components/workspaces/copy-to-matter-failures";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { toSafeId } from "@/lib/safe-id";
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

type MoveMode = "copy" | "move";

type TransferIntent = {
  workspaceId: string;
  items: Pick<CopyToMatterEntity, "entityId" | "entityName">[];
  action: MoveMode;
  destination: MatterTarget;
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

/** The dialog stays open on a partial copy: repeating it copies the rest. */
const transferOutcome = (action: MoveMode, failedCount: number) =>
  action === "copy" && failedCount > 0 ? "partial" : "transferred";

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
  const navigate = useNavigate();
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
  const resolveTarget = useResolveMatterTarget();
  const targetIdFor = useCopyTargetIds();
  const refusalReason = useTransferRefusalReason();
  const showMoreLabel = useShowMoreLabel();

  const transferEntities = getCopyToMatterRootEntities(entities);
  const singleEntity =
    transferEntities.length === 1 ? transferEntities.at(0) : undefined;

  // Both the sidebar and row actions can unmount the entire dialog. Track
  // work on the query client so a remount still sees the submitted move.
  const mutationKey = [TRANSFER_KEY, sourceWorkspaceId] as const;
  const transfers = useObservedMutationState({
    filters: { mutationKey },
    select: ({ status, data }) => ({ status, data }),
  });
  const busy =
    submitting || transfers.some(({ status }) => status === "pending");
  // Keep the open selection disabled even if the mutation is collected
  // before the reviewer dismisses this replacement dialog.
  const [movedBeforeEviction, setMovedBeforeEviction] = useState(false);
  const sourceMoved =
    movedBeforeEviction ||
    transfers.some(({ data }) => movedSelection(data, transferEntities));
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
      return { outcome: "refused" as const, moved };
    }
    const { workspaceId: targetWorkspaceId, parentId: targetParentId } =
      resolved.value;
    if (destination.type === "pending" && isMounted()) {
      // A staged folder now exists; keep it so a retry after a failed transfer
      // does not create a second one.
      setTarget({
        type: "existing",
        workspaceId: targetWorkspaceId,
        parentId: targetParentId,
      });
    }

    const failures: CopyToMatterFailure[] = [];
    let firstError: unknown;
    for (const { entityId, entityName } of items) {
      const result = await Result.tryPromise(async () => {
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });

        // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- sequential bulk copy/move: a partial failure leaves a deterministic prefix transferred, and the run continues to report every item that stayed
        const { data, error } = await entitiesApi["copy-to-workspace"].post({
          entityId: toSafeId<"entity">(entityId),
          targetWorkspaceId: toSafeId<"workspace">(targetWorkspaceId),
          targetParentId: targetParentId
            ? toSafeId<"entity">(targetParentId)
            : null,
          deleteSource: action === "move",
          targetEntityId: targetIdFor({ ...resolved.value, entityId, action }),
        });
        return { data, error };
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
      if (error) {
        firstError ??= toAPIError(error);
        failures.push({
          entityId,
          entityName,
          reason: refusalReason(error.value),
        });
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

    // The dialog already names a single item.
    const failureDescription =
      items.length === 1 ? (
        failures.at(0)?.reason
      ) : (
        <TransferFailures failures={failures} showMore={showMoreLabel} />
      );
    if (failures.length === items.length) {
      notifyUserError(firstError, t("errors.actionFailed"), {
        description: failureDescription,
      });
      return { outcome: "refused" as const, moved };
    }

    const successTitle =
      action === "copy"
        ? t("workspaces.copyToMatter.copied")
        : t("workspaces.copyToMatter.moved");
    const goToMatterAction = {
      label: t("workspaces.copyToMatter.goToMatter"),
      onClick: () => {
        detached(
          navigate({
            to: "/workspaces/$workspaceId",
            params: { workspaceId: targetWorkspaceId },
          }),
          "copy-to-matter-dialog.navigate",
        );
      },
    };
    if (failures.length > 0) {
      stellaToast.add({
        title:
          action === "copy"
            ? successTitle
            : t("workspaces.copyToMatter.notMovedCount", {
                count: failures.length,
              }),
        description: failureDescription,
        type: "warning",
        action: goToMatterAction,
        timeout: 0,
      });
    } else {
      stellaToast.add({
        title: successTitle,
        type: "success",
        action: goToMatterAction,
        timeout: 10_000,
      });
    }

    return { outcome: transferOutcome(action, failures.length), moved };
  };

  const transfer = useResourceMutation({
    resource: { mutation: "transferEntities" },
    mutationKey,
    mutationFn: handleSubmit,
    // Never replay a partially completed batch after a reconnect.
    networkMode: "always",
    retry: false,
  });
  const submit = async () => {
    if (!target || sourceMoved || transferEntities.length === 0) {
      return;
    }
    // A different form may have submitted or finished before its cache
    // notification reaches this render.
    const current = queryClient.getMutationCache().findAll({ mutationKey });
    if (
      current.some(
        ({ state }) =>
          state.status === "pending" ||
          movedSelection(state.data, transferEntities),
      )
    ) {
      return;
    }
    const intent = {
      workspaceId: sourceWorkspaceId,
      items: transferEntities.map(({ entityId, entityName }) => ({
        entityId,
        entityName,
      })),
      action: mode,
      destination: target,
    };
    await flight.run(async () => {
      const result = await transfer.mutateAsync(intent);
      if (result.outcome === "transferred" && isMounted()) {
        onOpenChange(false);
      }
    });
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
        <Button
          disabled={submitting}
          disabledReason={t("common.loading")}
          onClick={() => onOpenChange(false)}
          variant="ghost"
        >
          {t("common.cancel")}
        </Button>
        <Button
          disabled={
            !target || busy || sourceMoved || transferEntities.length === 0
          }
          disabledReason={disabledReason()}
          onClick={() => {
            detached(submit(), "copy-to-matter-dialog.submit");
          }}
        >
          {(() => {
            if (busy) {
              return t("common.loading");
            }
            if (mode === "copy") {
              return t("common.copy");
            }
            return t("workspaces.copyToMatter.moveButton");
          })()}
        </Button>
      </DialogFooter>
    </>
  );
};
