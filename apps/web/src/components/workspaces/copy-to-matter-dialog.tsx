import { useId, useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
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
  itemWithLosses,
  type MoveMode,
  NO_LOSSES,
  type RefusedFiles,
  type TransferItem,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import {
  type LeftOutAnswer,
  useTransferRefusalReason,
} from "@/components/workspaces/copy-to-matter-failures";
import { TransferLossesStep } from "@/components/workspaces/copy-to-matter-losses";
import {
  type TransferReport,
  useReportTransfer,
} from "@/components/workspaces/copy-to-matter-report";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { queryView } from "@/lib/query-view.logic";
import { tasksQueryRoot } from "@/lib/resource-query-roots.logic";
import { type SafeId, toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { workspacesOptions } from "@/lib/workspaces/queries";
import { workspacesKeys } from "@/lib/workspaces/queries.logic";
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
  items: TransferItem[];
  action: MoveMode;
  destination: MatterTarget;
  /** The name the person chose the destination by; null when not known. */
  matterName: string | null;
};

/** The items a move left in place until the person decides about each. */
type LossesStep = {
  /** Counts the questions of this opening: each one is read anew. */
  round: number;
  /** They move once the person accepts what they lose. */
  items: TransferItem[];
  /** They can only be copied. */
  refused: RefusedFiles[];
  destination: MatterTarget;
  matterName: string | null;
  /** The names of the items of the selection that have already moved. */
  movedNames: string[];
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
      <div className="flex flex-wrap gap-2">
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
  item: TransferItem;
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
    const { taskLinks, droppedColumns } = item.losses;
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
      ...(taskLinks > 0 && { confirmedTaskLinks: taskLinks }),
      ...(droppedColumns !== null && {
        confirmedDroppedColumns: droppedColumns.confirmation,
      }),
    });
    return error ? { data: null, error } : { data, error: null };
  });

type TransferItemsOptions = Omit<
  TransferIntent,
  "destination" | "matterName"
> & {
  target: RequestTransferOptions["target"];
  targetIdFor: ReturnType<typeof useCopyTargetIds>;
  refusalReason: ReturnType<typeof useTransferRefusalReason>;
  /** The reason of an item whose request got no answer. */
  noAnswerReason: string;
};

/** Sends the items one by one and sorts what became of each. */
const transferItems = async ({
  workspaceId,
  items,
  action,
  target,
  targetIdFor,
  refusalReason,
  noAnswerReason,
}: TransferItemsOptions) => {
  const moved: string[] = [];
  const failures: CopyToMatterFailure[] = [];
  const lossyItems: TransferItem[] = [];
  const refused: RefusedFiles[] = [];
  /** The items that wait for an answer, as failures. */
  const unanswered: CopyToMatterFailure[] = [];
  const leftOut: LeftOutAnswer[] = [];
  let firstError: unknown;
  let firstUnansweredError: unknown;
  for (const item of items) {
    const { entityId, entityName } = item;
    const failed = (reason: string) => ({ entityId, entityName, reason });
    // One at a time: a partial failure leaves a deterministic prefix
    // transferred, and the run goes on to report every item that stayed.
    const result = await requestTransfer({
      workspaceId,
      item,
      action,
      target,
      targetEntityId: targetIdFor({ ...target, entityId, action }),
    });

    if (Result.isError(result)) {
      firstError ??= result.error;
      failures.push(failed(noAnswerReason));
      continue;
    }
    const { data, error } = result.value;
    if (!error) {
      leftOut.push(data);
      if (action === "move") {
        moved.push(entityId);
      }
      continue;
    }
    const failure = failed(refusalReason(error.value));
    const refusal =
      error.value && error.value.code !== API_VALIDATION_ERROR_CODE
        ? error.value
        : null;
    const files =
      refusal?.droppedColumns?.type === "files" ? refusal.droppedColumns : null;
    const lossyItem = refusal === null ? null : itemWithLosses(item, refusal);
    if (files === null && lossyItem === null) {
      firstError ??= toAPIError(error);
      failures.push(failure);
      continue;
    }
    firstUnansweredError ??= toAPIError(error);
    unanswered.push(failure);
    if (files !== null) {
      refused.push({ item, files });
    } else if (lossyItem !== null) {
      lossyItems.push(lossyItem);
    }
  }
  return {
    moved,
    failures,
    lossyItems,
    refused,
    unanswered,
    leftOut,
    firstError,
    firstUnansweredError,
  };
};

type TransferRun = Awaited<ReturnType<typeof transferItems>>;

type ReportsOfOptions = Pick<
  TransferReport,
  "action" | "targetWorkspaceId" | "matterName" | "named"
> & { run: TransferRun };

/** The reports of a run: what became of it, and what still waits. */
const reportsOf = ({ run, named, ...transfer }: ReportsOfOptions) => ({
  settled: {
    ...transfer,
    // Every transferred item answers with what it left out.
    settledCount: run.leftOut.length + run.failures.length,
    failures: run.failures,
    leftOut: run.leftOut,
    firstError: run.firstError,
    named,
  } satisfies TransferReport,
  unanswered: {
    ...transfer,
    settledCount: run.unanswered.length,
    failures: run.unanswered,
    leftOut: [],
    firstError: run.firstUnansweredError,
    // Shown once the dialog is gone, so nothing else names the item.
    named: false,
  } satisfies TransferReport,
});

/**
 * The target's name, from the list the picker offers it in. Undefined while the
 * list loads; null when it does not tell, and a transfer goes on without it.
 */
const useMatterName = (target: MatterTarget | null) => {
  const { activeOrganizationId } = useAuthenticatedUser();
  // The picker shows the list's own failure, with the way to load it again.
  const list = queryView(useQuery(workspacesOptions(activeOrganizationId)));
  switch (list.type) {
    case "pending":
      return undefined;
    case "error":
    case "empty":
      return null;
    case "items":
      return (
        list.items.workspaces.find(({ id }) => id === target?.workspaceId)
          ?.name ?? null
      );
    default:
      list satisfies never;
      return panic("Unhandled matter list state");
  }
};

/** What a run leaves out and the person still has to decide about. */
type KeptItems = Pick<LossesStep, "refused" | "movedNames">;

type LossesQuestionProps = {
  step: LossesStep;
  sourceWorkspaceId: string;
  named: boolean;
  submitting: boolean;
  onBack: () => void;
  send: (intent: TransferIntent, kept: KeptItems) => Promise<void>;
};

const LossesQuestion = ({
  step: { round, items, refused, destination, matterName, movedNames },
  sourceWorkspaceId,
  named,
  submitting,
  onBack,
  send,
}: LossesQuestionProps) => (
  <>
    {/* Nothing typed is lost here: closing leaves the items in place. */}
    <DialogFormState dirty={false} onDiscard={onBack} submitting={submitting} />
    <TransferLossesStep
      items={items}
      // A list that changed under the same title is still a new question.
      key={round}
      matterName={matterName}
      movedNames={movedNames}
      named={named}
      onBack={movedNames.length > 0 ? undefined : onBack}
      onCopy={() => {
        detached(
          send(
            {
              workspaceId: sourceWorkspaceId,
              // A copy loses nothing, so there is nothing to agree to.
              items: [...items, ...refused.map(({ item }) => item)].map(
                (item) => ({ ...item, losses: NO_LOSSES }),
              ),
              action: "copy",
              destination,
              matterName,
            },
            { refused: [], movedNames },
          ),
          "copy-to-matter-dialog.copy-instead",
        );
      }}
      onMove={() => {
        detached(
          send(
            {
              workspaceId: sourceWorkspaceId,
              items,
              action: "move",
              destination,
              matterName,
            },
            { refused, movedNames },
          ),
          "copy-to-matter-dialog.confirm-losses",
        );
      }}
      refused={refused}
      submitting={submitting}
    />
  </>
);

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
  const targetName = useMatterName(target);
  const [step, setStep] = useState<LossesStep | null>(null);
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
    matterName,
  }: TransferIntent) => {
    const resolved = await resolveTarget(destination);
    if (Result.isError(resolved)) {
      notifyUserError(resolved.error, t("errors.actionFailed"));
      return { outcome: "refused" as const, moved: [], waiting: null };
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

    const run = await transferItems({
      workspaceId,
      items,
      action,
      target: resolved.value,
      targetIdFor,
      refusalReason,
      noAnswerReason: t("errors.actionFailed"),
    });

    // The resource mutation refreshes the source. A partial batch can
    // also have committed items in the other matter.
    await Promise.all([
      invalidateChangedEntities({
        queryClient,
        workspaceId: targetWorkspaceId,
        entityIds: [],
      }),
      queryClient.invalidateQueries({
        queryKey: tasksQueryRoot(targetWorkspaceId),
      }),
      queryClient.invalidateQueries({
        queryKey: workspacesKeys.overview(targetWorkspaceId),
      }),
    ]);

    const { settled, unanswered } = reportsOf({
      run,
      action,
      targetWorkspaceId,
      matterName,
      named: singleEntity !== undefined,
    });
    if (unanswered.settledCount === 0) {
      return { outcome: report(settled), moved: run.moved, waiting: null };
    }
    // The next step says itself what has moved; a failure needs its own word.
    const told = settled.failures.length > 0 || !isMounted();
    if (told) {
      report(settled);
    }
    return {
      outcome: "refused" as const,
      moved: run.moved,
      waiting: {
        items: run.lossyItems,
        refused: run.refused,
        destination: resolvedDestination,
        unreported: told ? [unanswered] : [settled, unanswered],
      },
    };
  };

  const transfer = useResourceMutation({
    resource: { mutation: "transferEntities" },
    mutationKey,
    mutationFn: handleSubmit,
    // Never replay a partially completed batch.
    retry: false,
  });
  /** `kept` stays out of the intent and is still to be decided after it. */
  const send = async (intent: TransferIntent, kept: KeptItems) => {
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
      const { outcome, moved, waiting } = await transfer.mutateAsync(intent);
      if (!isMounted()) {
        if (waiting !== null) {
          // With the dialog gone nobody can be asked.
          for (const unreported of waiting.unreported) {
            report(unreported);
          }
        }
        return;
      }
      if (waiting === null && outcome !== "transferred") {
        // Nothing is decided; the same step can be tried again.
        return;
      }
      const refused = [...kept.refused, ...(waiting ? waiting.refused : [])];
      const items = waiting ? waiting.items : [];
      if (items.length === 0 && refused.length === 0) {
        onOpenChange(false);
        return;
      }
      setStep((previous) => ({
        round: (previous?.round ?? 0) + 1,
        items,
        refused,
        destination: waiting ? waiting.destination : intent.destination,
        matterName: intent.matterName,
        movedNames: [
          ...kept.movedNames,
          ...intent.items
            .filter(({ entityId }) => moved.includes(entityId))
            .map(({ entityName }) => entityName),
        ],
      }));
    });
  };
  const submit = async () => {
    if (
      !target ||
      targetName === undefined ||
      sourceMoved ||
      transferEntities.length === 0
    ) {
      return;
    }
    await send(
      {
        workspaceId: sourceWorkspaceId,
        items: transferEntities.map((entity) => ({
          ...entity,
          losses: NO_LOSSES,
        })),
        action: mode,
        destination: target,
        matterName: targetName,
      },
      { refused: [], movedNames: [] },
    );
  };

  if (step !== null) {
    return (
      <LossesQuestion
        named={singleEntity !== undefined}
        onBack={() => setStep(null)}
        send={send}
        sourceWorkspaceId={sourceWorkspaceId}
        step={step}
        submitting={submitting}
      />
    );
  }

  const disabledReason = () => {
    if (sourceMoved) {
      return t("workspaces.copyToMatter.sourceChanged");
    }
    return busy || targetName === undefined
      ? t("common.loading")
      : t("common.selectAMatter");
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
                !target ||
                targetName === undefined ||
                busy ||
                sourceMoved ||
                transferEntities.length === 0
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
    </>
  );
};

const transferLabel = (busy: boolean, mode: MoveMode) => {
  if (busy) {
    return "common.loading";
  }
  return mode === "copy" ? "common.copy" : "workspaces.copyToMatter.moveButton";
};
