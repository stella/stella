import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { isReviewFlag, REVIEW_FLAG } from "@stll/api-contract";
import type { ReviewFlag } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useLayoutSyncEffect } from "@stll/ui/effects";
import {
  CheckCircle2Icon,
  LockIcon,
  LockOpenIcon,
  XIcon,
} from "@stll/ui/icons";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  REVIEW_FLAG_PRESENTATION,
  ReviewFlagMenuItems,
  useReviewFlagLabel,
} from "@/components/review-flags";
import Tooltip from "@/components/tooltip";
import { UserIdentityAvatar } from "@/components/user-avatar";
import { useTimedSave } from "@/hooks/use-timed-save";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { formatRelativeTime } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceCellMetadata } from "@/lib/types";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import {
  type CellChange,
  type CellEdit,
  cellOverrideKey,
  type CellTarget,
  cellValues,
  requestedLock,
  useCellMetadataOverridesStore,
} from "@/routes/_protected.workspaces/$workspaceId/-components/cell-metadata-overrides-store";
import { retainUntilCellRead } from "@/routes/_protected.workspaces/$workspaceId/-components/cell-metadata-refresh";

const NO_MANUAL_FLAGS: readonly ReviewFlag[] = Object.freeze([]);

const VERIFIED_FLAG_ID = REVIEW_FLAG.VERIFIED;

// One vocabulary, one presentation: the cell corner, the cell menu and the
// review finding card all read `REVIEW_FLAG_PRESENTATION`.
type CellFlagId = ReviewFlag;

type CellFlagDefinition = (typeof REVIEW_FLAG_PRESENTATION)[CellFlagId] & {
  id: CellFlagId;
};

const cellFlagDefinition = (id: CellFlagId): CellFlagDefinition => ({
  ...REVIEW_FLAG_PRESENTATION[id],
  id,
});

const VERIFIED_CELL_FLAG = cellFlagDefinition(VERIFIED_FLAG_ID);

// The 12px corner badges sit 2px from the cell edge and end 14px down: inside
// the cell's 8px padding and the space above a value's first line (a `py-1`
// control, or a shorter item centred on that line), so they never cover text.
// Their backing is a plain tint to keep the badges in the cell's layer.
const CELL_CORNER_CLASS = {
  start: "absolute start-0.5 top-0.5 z-20",
  end: "absolute end-0.5 top-0.5 z-20",
} as const;

export const getCellFlagById = (
  flagId: string,
): CellFlagDefinition | undefined =>
  isReviewFlag(flagId) ? cellFlagDefinition(flagId) : undefined;

// Determines which active flag colors the cell background tint when
// several flags coexist. Verified wins (the desired final state),
// then the most pressing review/issue flags.
const TINT_PRIORITY = [
  REVIEW_FLAG.VERIFIED,
  REVIEW_FLAG.CONTRADICTION,
  REVIEW_FLAG.FOLLOW_UP,
  REVIEW_FLAG.NEEDS_REVIEW,
  REVIEW_FLAG.IMPORTANT,
] as const satisfies readonly CellFlagId[];

type MissingTintPriority = Exclude<CellFlagId, (typeof TINT_PRIORITY)[number]>;

true satisfies MissingTintPriority extends never ? true : never;

type FlagProvenance = NonNullable<
  WorkspaceCellMetadata["flagProvenance"]
>[string];

type LockProvenance = NonNullable<WorkspaceCellMetadata["lockProvenance"]>;

export const useFlagLabel = useReviewFlagLabel;

type CellMetadataFlagsProps = CellTarget & {
  metadata: WorkspaceCellMetadata | undefined;
};

type CellWrite = { target: CellTarget; edit: CellEdit };

const writeCell = async ({ target: cell, edit }: CellWrite) => {
  // A paused write may resume after an account switch reset the store.
  if (
    useCellMetadataOverridesStore.getState().overrides[cellOverrideKey(cell)]
      ?.pending !== edit
  ) {
    return;
  }
  // The API applies requested minus base as additions, and base minus
  // requested as removals. Never replay a stale snapshot of other flags.
  const baseManualFlags: ReviewFlag[] = [];
  const manualFlags: ReviewFlag[] = [];
  for (const [flag, { active }] of edit.flags) {
    (active ? manualFlags : baseManualFlags).push(flag);
  }
  const locked = requestedLock(edit);
  const response = await api
    .fields({ workspaceId: toSafeId<"workspace">(cell.workspaceId) })
    .metadata.patch({
      entityId: toSafeId<"entity">(cell.entityId),
      propertyId: toSafeId<"property">(cell.propertyId),
      baseManualFlags,
      manualFlags,
      ...(locked !== undefined && { locked }),
    });
  unwrapApiResponse(response);
};

export const CellMetadataFlags = ({
  metadata,
  flags,
  showActions,
}: {
  metadata: WorkspaceCellMetadata | undefined;
  flags: ReturnType<typeof useCellMetadataFlags>;
  showActions: boolean;
}) => {
  const t = useTranslations();
  const getFlagLabel = useFlagLabel();
  const {
    activeFlags,
    isLocked,
    lockProvenance,
    setLocked,
    tintFlag,
    toggleFlag,
  } = flags;
  const hasActiveFlag = activeFlags.length > 0;
  const verifiedProvenance = metadata?.flagProvenance?.[VERIFIED_FLAG_ID];

  return (
    <>
      {tintFlag && (
        <span
          aria-hidden
          // Negative z-index keeps the tint behind cell text. The
          // parent WorkspaceGridCell sets `relative z-0`, which
          // creates a stacking context so this stays scoped to the
          // cell.
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundColor: tintFlag.background,
            opacity: 0.28,
            zIndex: -1,
          }}
        />
      )}
      {isLocked && (
        <CellLockBadge
          onUnlock={() => setLocked(false)}
          provenance={lockProvenance}
        />
      )}
      {!isLocked && showActions && (
        <Tooltip
          content={t("workspaces.table.lock.lock")}
          render={
            <Button
              aria-label={t("workspaces.table.lock.lock")}
              className={cn(CELL_CORNER_CLASS.start, "flex")}
              data-row-expansion-ignore
              onClick={(event) => {
                event.stopPropagation();
                setLocked(true);
              }}
              focusRing="inside"
              shape="round"
              variant="plain"
            />
          }
        >
          <span className="text-foreground-ghost bg-background/85 flex size-3 items-center justify-center rounded-full">
            <LockOpenIcon className="size-2.5" strokeWidth={2.5} />
          </span>
        </Tooltip>
      )}
      {hasActiveFlag && (
        <CellCornerFlag
          flags={activeFlags}
          metadata={metadata}
          onDrop={toggleFlag}
        />
      )}
      {!hasActiveFlag && showActions && (
        <Tooltip
          className="max-w-72 text-wrap"
          content={
            <FlagProvenanceTooltip
              flag={VERIFIED_CELL_FLAG}
              metadata={verifiedProvenance}
            />
          }
          render={
            <Button
              aria-label={getFlagLabel(VERIFIED_FLAG_ID)}
              className={cn(CELL_CORNER_CLASS.end, "flex")}
              onClick={(event) => {
                event.stopPropagation();
                toggleFlag(VERIFIED_FLAG_ID);
              }}
              focusRing="inside"
              shape="round"
              variant="plain"
            />
          }
        >
          <span className="text-foreground-ghost bg-background/85 flex size-3 items-center justify-center rounded-full">
            <CheckCircle2Icon className="size-2.5" strokeWidth={2.5} />
          </span>
        </Tooltip>
      )}
    </>
  );
};

type CellCornerFlagProps = {
  flags: CellFlagDefinition[];
  metadata: WorkspaceCellMetadata | undefined;
  onDrop: (flag: CellFlagId) => void;
};

const CellCornerFlag = ({ flags, metadata, onDrop }: CellCornerFlagProps) => {
  const getFlagLabel = useFlagLabel();
  if (flags.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(CELL_CORNER_CLASS.end, "flex items-center gap-1")}
      data-row-expansion-ignore
    >
      {flags.map((flag) => {
        const Icon = flag.icon;
        const provenance = metadata?.flagProvenance?.[flag.id];
        return (
          <Tooltip
            className="max-w-72 text-wrap"
            content={
              <FlagProvenanceTooltip flag={flag} metadata={provenance} />
            }
            key={flag.id}
            render={
              <Button
                aria-label={getFlagLabel(flag.id)}
                className="flex"
                data-row-expansion-ignore
                onClick={(event) => {
                  event.stopPropagation();
                  onDrop(flag.id);
                }}
                focusRing="inside"
                shape="round"
                variant="plain"
              />
            }
          >
            <span
              className="bg-background/85 flex size-3 items-center justify-center rounded-full"
              style={{ color: flag.color }}
            >
              <Icon className="size-2.5" strokeWidth={2.5} />
            </span>
          </Tooltip>
        );
      })}
    </div>
  );
};

type CellLockBadgeProps = {
  provenance: LockProvenance | undefined;
  onUnlock: () => void;
};

const CellLockBadge = ({ provenance, onUnlock }: CellLockBadgeProps) => {
  const t = useTranslations();
  const displayName = provenance?.lockedByName ?? null;
  const relativeTime = provenance
    ? formatRelativeTime(provenance.lockedAt)
    : null;

  const tooltipContent = provenance ? (
    <span className="flex min-w-0 items-center gap-2">
      <UserIdentityAvatar
        className="size-5 shrink-0 text-(length:--avatar-initials-xs)"
        image={provenance.lockedByImage}
        name={displayName}
      />
      <span className="min-w-0">
        <TruncatedText className="font-medium" hint={false}>
          {t("workspaces.table.lock.locked")}
        </TruncatedText>
        <TruncatedText className="text-muted-foreground text-xs" hint={false}>
          {displayName ? (
            <>
              <BidiText>{displayName}</BidiText>
              {" · "}
              {relativeTime}
            </>
          ) : (
            relativeTime
          )}
        </TruncatedText>
      </span>
    </span>
  ) : (
    <span>{t("workspaces.table.lock.locked")}</span>
  );

  return (
    <Tooltip
      className="max-w-72 text-wrap"
      content={tooltipContent}
      render={
        <Button
          aria-label={t("workspaces.table.lock.unlock")}
          className={cn(CELL_CORNER_CLASS.start, "flex")}
          data-row-expansion-ignore
          onClick={(event) => {
            event.stopPropagation();
            onUnlock();
          }}
          focusRing="inside"
          shape="round"
          variant="plain"
        >
          <span className="text-foreground animate-in fade-in-0 zoom-in-75 bg-background/85 flex size-3 items-center justify-center rounded-full duration-150 motion-reduce:animate-none">
            <LockIcon className="size-2.5" strokeWidth={2.5} />
          </span>
        </Button>
      }
    />
  );
};

type FlagProvenanceTooltipProps = {
  flag: CellFlagDefinition;
  metadata: FlagProvenance | undefined;
};

const FlagProvenanceTooltip = ({
  flag,
  metadata,
}: FlagProvenanceTooltipProps) => {
  const getFlagLabel = useFlagLabel();
  const displayName = metadata?.addedByName ?? null;
  const relativeTime = metadata ? formatRelativeTime(metadata.addedAt) : null;
  const label = getFlagLabel(flag.id);

  if (!metadata) {
    return <span>{label}</span>;
  }

  return (
    <span className="flex min-w-0 items-center gap-2">
      <UserIdentityAvatar
        className="size-5 shrink-0 text-(length:--avatar-initials-xs)"
        image={metadata.addedByImage}
        name={displayName}
      />
      <span className="min-w-0">
        <TruncatedText className="font-medium" hint={false}>
          {label}
        </TruncatedText>
        <TruncatedText className="text-muted-foreground text-xs" hint={false}>
          {displayName ? (
            <>
              <BidiText>{displayName}</BidiText>
              {" · "}
              {relativeTime}
            </>
          ) : (
            relativeTime
          )}
        </TruncatedText>
      </span>
    </span>
  );
};

export const CellLockMenuItem = ({
  workspaceId,
  entityId,
  propertyId,
  metadata,
}: CellMetadataFlagsProps) => {
  const t = useTranslations();
  const { isLocked, setLocked } = useCellMetadataFlags({
    entityId,
    metadata,
    propertyId,
    workspaceId,
  });

  return (
    <MenuItem onClick={() => setLocked(!isLocked)}>
      {isLocked ? <LockOpenIcon /> : <LockIcon />}
      {isLocked
        ? t("workspaces.table.lock.unlock")
        : t("workspaces.table.lock.lock")}
    </MenuItem>
  );
};

export const CellMetadataMenuSection = ({
  workspaceId,
  entityId,
  propertyId,
  metadata,
}: CellMetadataFlagsProps) => {
  const t = useTranslations();
  const { activeFlags, clearFlags, toggleFlag } = useCellMetadataFlags({
    entityId,
    metadata,
    propertyId,
    workspaceId,
  });

  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>{t("workspaces.table.flagCell")}</MenuGroupLabel>
        <ReviewFlagMenuItems
          active={activeFlags.map((flag) => flag.id)}
          onToggle={toggleFlag}
        />
      </MenuGroup>
      {activeFlags.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItem className="min-h-7 py-0.5 text-sm" onClick={clearFlags}>
            <XIcon className="size-3.5 shrink-0 opacity-75" />
            <TruncatedText className="flex-1">
              {t("workspaces.table.clearFlags")}
            </TruncatedText>
          </MenuItem>
        </>
      )}
    </>
  );
};

export const useCellMetadataFlags = ({
  workspaceId,
  entityId,
  propertyId,
  metadata,
}: CellMetadataFlagsProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const target = { workspaceId, entityId, propertyId };
  const key = cellOverrideKey(target);
  const override = useCellMetadataOverridesStore(
    (state) => state.overrides[key],
  );
  const manualFlags = metadata?.manualFlags ?? NO_MANUAL_FLAGS;
  const serverLocked = metadata?.locked === true;
  const server = { manualFlags, locked: serverLocked };
  const { manualFlags: currentManualFlags, locked: isLocked } = cellValues(
    override,
    server,
  );
  const activeFlags = currentManualFlags.flatMap((flagId) => {
    const flag = getCellFlagById(flagId);
    return flag === undefined ? [] : [flag];
  });
  const hasVerifiedFlag = currentManualFlags.includes(VERIFIED_FLAG_ID);
  const tintFlag =
    TINT_PRIORITY.flatMap((flagId) => {
      if (!currentManualFlags.includes(flagId)) {
        return [];
      }
      const flag = getCellFlagById(flagId);
      return flag === undefined ? [] : [flag];
    }).at(0) ?? null;

  const drain = async ({ target: cell, edit }: CellWrite) => {
    const store = useCellMetadataOverridesStore.getState();
    const scope = cellOverrideKey(cell);
    if (!store.claim(scope, edit)) {
      return;
    }
    let next: CellEdit | undefined = edit;
    while (next) {
      // Capture the scope at dispatch. A recycled table cell may already be
      // rendering another target when its previous timer flushes.
      const mutation = queryClient.getMutationCache().build(queryClient, {
        scope: { id: scope },
        mutationFn: writeCell,
      });
      const sent = next;
      // await-in-loop: each change depends on whether the previous one landed.
      const result = await Result.tryPromise({
        try: async () => await mutation.execute({ target: cell, edit: sent }),
        catch: (cause) => cause,
      });
      if (
        useCellMetadataOverridesStore.getState().overrides[scope]?.pending !==
        sent
      ) {
        return;
      }
      if (result.isErr()) {
        const { error } = result;
        const refused =
          APIError.is(error) && error.status >= 400 && error.status < 500;
        notifyUserError(error, t("errors.actionFailed"), {
          description: userErrorFromThrown(error, t("common.unexpectedError")),
        });
        if (refused) {
          next = store.settle(scope, sent, "refused");
          continue;
        }
      }
      // A gateway timeout can follow a committed PATCH. Neither an offline
      // read nor a slow sibling may block dispatching the next edit.
      retainUntilCellRead(queryClient, cell, sent);
      detached(
        invalidateChangedEntities({
          queryClient,
          workspaceId: cell.workspaceId,
          entityIds: [cell.entityId],
          options: { throwOnError: true },
        }).catch((error: unknown) => {
          notifyUserError(error, t("errors.actionFailed"));
        }),
        "cell-metadata-flags.refresh",
      );
      next = store.settle(scope, sent, result.isOk() ? "saved" : "uncertain");
    }
  };

  const flush = useTimedSave({
    save: drain,
    waitMs: 200,
    storesTypedText: false,
  });
  useLayoutSyncEffect(() => () => flush.flush(), [key, flush]);

  const readLatest = () =>
    cellValues(useCellMetadataOverridesStore.getState().overrides[key], server);
  const writeOverride = (
    edit: CellChange,
    timing: "immediate" | "debounced",
  ) => {
    const queued = useCellMetadataOverridesStore
      .getState()
      .queue(key, edit, server);
    if (!queued) {
      return;
    }
    flush({ target, edit: queued });
    if (timing === "immediate") {
      flush.flush();
    }
  };

  const toggleFlag = (flagId: CellFlagId) => {
    const active = !readLatest().manualFlags.includes(flagId);
    writeOverride({ flags: new Map([[flagId, active]]) }, "debounced");
  };

  const clearFlags = () => {
    // Clearing also covers a removal still waiting for its acknowledgement.
    const all = new Set([...manualFlags, ...readLatest().manualFlags]);
    writeOverride(
      {
        flags: new Map([...all].map((flag) => [flag, false])),
      },
      "immediate",
    );
  };

  const setLocked = (locked: boolean) => {
    writeOverride({ flags: new Map(), locked }, "immediate");
  };

  const lockProvenance = metadata?.lockProvenance;

  return {
    activeFlags,
    clearFlags,
    hasVerifiedFlag,
    isLocked,
    lockProvenance,
    setLocked,
    tintFlag,
    toggleFlag,
  };
};
