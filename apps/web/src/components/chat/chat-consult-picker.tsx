import { type ReactNode, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  CHAT_CONSULT_LOCAL_MODE,
  CHAT_CONSULT_MAX_WORKERS,
  CHAT_CONSULT_MIN_WORKERS,
  type ChatConsultWorkerTarget,
} from "@stll/api-contract/chat-consult";
import { Button } from "@stll/ui/button";
import { CheckIcon, SplitIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { AIProviderIcon } from "@/components/ai-provider-icons";
import {
  buildCloudConsultCandidates,
  buildConsultLinkedFolders,
  buildConsultRequest,
  buildLocalConsultCandidates,
  canUseLocalConsultTools,
  type ConsultModelCandidate,
  consultTargetKey,
  isAllLocalConsult,
  LOCAL_HARNESS_DISPLAY_NAME,
  toggleConsultTarget,
} from "@/components/chat/chat-consult-picker.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import {
  setChatConsult,
  useChatConsult,
} from "@/features/chat/chat-consult-store";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  localRunnersOptions,
  modelOptionsOptions,
} from "@/features/chat/queries";
import { useFormatter } from "@/i18n/formatting-context";
import { type QueryView, queryView } from "@/lib/query-view.logic";

type ConsultCandidateListProps = {
  candidates: readonly ConsultModelCandidate[];
  selectedKeys: ReadonlySet<string>;
  selectedCount: number;
  maxReachedReason: string;
  onToggle: (target: ChatConsultWorkerTarget) => void;
};

const ConsultCandidateList = ({
  candidates,
  selectedKeys,
  selectedCount,
  maxReachedReason,
  onToggle,
}: ConsultCandidateListProps) => (
  <div className="space-y-0.5">
    {candidates.map((candidate) => {
      const checked = selectedKeys.has(candidate.key);
      const atMax = !checked && selectedCount >= CHAT_CONSULT_MAX_WORKERS;
      return (
        <Button
          aria-pressed={checked}
          className="w-full justify-start"
          disabled={atMax}
          disabledReason={maxReachedReason}
          key={candidate.key}
          onClick={() => onToggle(candidate.target)}
          size="sm"
          variant={checked ? "secondary" : "ghost"}
        >
          <AIProviderIcon
            className="size-3.5 shrink-0"
            provider={candidate.provider}
          />
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-start">
            <TruncatedText className="text-xs">{candidate.label}</TruncatedText>
            {candidate.kind === "local" && (
              <span className="text-muted-foreground text-2xs shrink-0">
                {LOCAL_HARNESS_DISPLAY_NAME[candidate.harness]}
              </span>
            )}
          </span>
          {checked && (
            <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
          )}
        </Button>
      );
    })}
  </div>
);

const ConsultCatalogSection = ({
  title,
  view,
  candidates,
  emptyText,
  selectedKeys,
  selectedCount,
  maxReachedReason,
  onToggle,
}: {
  title: string;
  view: QueryView<unknown, Error>;
  candidates: readonly ConsultModelCandidate[];
  emptyText?: string | undefined;
  selectedKeys: ReadonlySet<string>;
  selectedCount: number;
  maxReachedReason: string;
  onToggle: (target: ChatConsultWorkerTarget) => void;
}) => {
  if (
    view.type !== "pending" &&
    view.type !== "error" &&
    candidates.length === 0 &&
    emptyText === undefined
  ) {
    return null;
  }
  let body: ReactNode;
  if (view.type === "pending" || view.type === "error") {
    body = <QueryViewFeedback view={view} />;
  } else if (candidates.length === 0) {
    body = (
      <p className="text-muted-foreground px-2 py-1.5 text-xs">{emptyText}</p>
    );
  } else {
    body = (
      <ConsultCandidateList
        candidates={candidates}
        maxReachedReason={maxReachedReason}
        onToggle={onToggle}
        selectedCount={selectedCount}
        selectedKeys={selectedKeys}
      />
    );
  }
  return (
    <div>
      <p className="text-muted-foreground text-2xs px-2 py-1 font-medium">
        {title}
      </p>
      {body}
    </div>
  );
};

type ChatConsultPickerProps = {
  activeOrganizationId: string;
  anonymized: boolean;
  disabled: boolean;
  threadRef: ChatThreadRef;
};

export const ChatConsultPicker = ({
  activeOrganizationId,
  anonymized,
  disabled,
  threadRef,
}: ChatConsultPickerProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const [draftWorkers, setDraftWorkers] = useState<
    readonly ChatConsultWorkerTarget[]
  >([]);
  const [allowLocalTools, setAllowLocalTools] = useState(false);
  const [selectedFolderId, setSelectedFolderId] = useState<string | undefined>(
    undefined,
  );
  const activeConsult = useChatConsult(threadRef);
  const selectedWorkers =
    activeConsult === null ? draftWorkers : activeConsult.workers;
  const effectiveLocalTools =
    activeConsult === null
      ? allowLocalTools
      : activeConsult.localMode === CHAT_CONSULT_LOCAL_MODE.tools;
  const effectiveFolderId =
    activeConsult === null ? selectedFolderId : activeConsult.linkedFolderId;
  const selectedKeys = new Set(selectedWorkers.map(consultTargetKey));

  const runnersView = queryView(
    useQuery({
      ...localRunnersOptions(activeOrganizationId),
      enabled: open,
    }),
  );
  const modelsView = queryView(
    useQuery({
      ...modelOptionsOptions(activeOrganizationId),
      enabled: open,
    }),
  );

  const runnersReadiness =
    runnersView.type === "items" ? runnersView.items : undefined;
  const localCandidates = buildLocalConsultCandidates(runnersReadiness);
  const linkedFolders = buildConsultLinkedFolders(
    runnersReadiness,
    selectedWorkers,
  );
  const localToolsAllowed = canUseLocalConsultTools(
    runnersReadiness,
    selectedWorkers,
  );
  const cloudCandidates = buildCloudConsultCandidates(
    modelsView.type === "items" ? modelsView.items.options : undefined,
  );

  const commitConsult = (
    workers: readonly ChatConsultWorkerTarget[],
    toolsEnabled: boolean,
    folderId: string | undefined,
  ) => {
    setChatConsult(
      threadRef,
      buildConsultRequest(workers, {
        localMode: toolsEnabled
          ? CHAT_CONSULT_LOCAL_MODE.tools
          : CHAT_CONSULT_LOCAL_MODE.completion,
        linkedFolderId: folderId,
      }),
    );
  };

  const handleToggle = (target: ChatConsultWorkerTarget) => {
    const next = toggleConsultTarget(selectedWorkers, target);
    const nextLocalTools =
      effectiveLocalTools && canUseLocalConsultTools(runnersReadiness, next);
    const nextFolders = buildConsultLinkedFolders(runnersReadiness, next);
    const nextFolderId =
      nextLocalTools &&
      effectiveFolderId !== undefined &&
      nextFolders.some((folder) => folder.id === effectiveFolderId)
        ? effectiveFolderId
        : undefined;
    setDraftWorkers(next);
    setAllowLocalTools(nextLocalTools);
    setSelectedFolderId(nextFolderId);
    commitConsult(next, nextLocalTools, nextFolderId);
  };

  const handleToggleLocalTools = () => {
    const nextTools = !effectiveLocalTools;
    const nextFolder = nextTools ? effectiveFolderId : undefined;
    setAllowLocalTools(nextTools);
    setSelectedFolderId(nextFolder);
    commitConsult(selectedWorkers, nextTools, nextFolder);
  };

  const handleSelectFolder = (folderId: string | undefined) => {
    setSelectedFolderId(folderId);
    commitConsult(selectedWorkers, true, folderId);
  };

  const handleClear = () => {
    setDraftWorkers([]);
    setAllowLocalTools(false);
    setSelectedFolderId(undefined);
    setChatConsult(threadRef, null);
  };

  const activeCount = activeConsult?.workers.length ?? 0;
  const allLocal =
    activeConsult !== null && isAllLocalConsult(activeConsult.workers);
  const isDisabled = disabled || anonymized;
  const selectRangeHint = t("chat.consult.selectRangeHint", {
    min: format.number(CHAT_CONSULT_MIN_WORKERS),
    max: format.number(CHAT_CONSULT_MAX_WORKERS),
  });

  let footerHint: string;
  if (selectedWorkers.length < CHAT_CONSULT_MIN_WORKERS) {
    footerHint = selectRangeHint;
  } else if (isAllLocalConsult(selectedWorkers)) {
    footerHint = t("chat.consult.localOnlyReady");
  } else {
    footerHint = t("chat.consult.readyCount", {
      count: format.number(selectedWorkers.length),
    });
  }

  return (
    <Popover
      onOpenChange={(nextOpen) => {
        if (!isDisabled) {
          setOpen(nextOpen);
        }
      }}
      open={open && !isDisabled}
    >
      <PopoverTrigger
        render={
          <Button
            aria-label={t("chat.consult.combineModels")}
            disabled={isDisabled}
            disabledReason={
              anonymized ? t("chat.consult.disabledAnonymized") : undefined
            }
            size={activeCount > 0 ? "xs" : "icon-xs"}
            tooltip={
              anonymized
                ? t("chat.consult.disabledAnonymized")
                : t("chat.consult.combineModels")
            }
            variant={activeCount > 0 ? "secondary" : "muted"}
          >
            <SplitIcon className="size-3.5 shrink-0" />
            {activeCount > 0 && (
              <span className="text-xs tabular-nums">
                {allLocal
                  ? t("chat.consult.activeLocalCount", {
                      count: format.number(activeCount),
                    })
                  : t("chat.consult.activeCount", {
                      count: format.number(activeCount),
                    })}
              </span>
            )}
          </Button>
        }
      />
      <PopoverPopup align="start" className="w-80" side="top">
        <div className="border-border flex items-center justify-between border-b pb-2">
          <div className="min-w-0">
            <p className="text-xs font-medium">
              {t("chat.consult.combineModels")}
            </p>
            <p className="text-muted-foreground text-2xs">
              {t("chat.consult.oneShotHint")}
            </p>
          </div>
          {selectedWorkers.length > 0 && (
            <Button onClick={handleClear} size="xs" variant="ghost">
              {t("common.reset")}
            </Button>
          )}
        </div>

        <ScrollArea axis="vertical" className="max-h-72">
          <div className="space-y-2 py-2">
            <ConsultCatalogSection
              candidates={localCandidates}
              emptyText={t("chat.consult.noLocalModels")}
              maxReachedReason={selectRangeHint}
              onToggle={handleToggle}
              selectedCount={selectedWorkers.length}
              selectedKeys={selectedKeys}
              title={t("chat.consult.localSection")}
              view={runnersView}
            />
            <ConsultCatalogSection
              candidates={cloudCandidates}
              maxReachedReason={selectRangeHint}
              onToggle={handleToggle}
              selectedCount={selectedWorkers.length}
              selectedKeys={selectedKeys}
              title={t("chat.consult.cloudSection")}
              view={modelsView}
            />
          </div>
        </ScrollArea>

        {localToolsAllowed && (
          <div className="border-border space-y-1.5 border-t pt-2">
            <Button
              aria-pressed={effectiveLocalTools}
              className="w-full justify-between"
              onClick={handleToggleLocalTools}
              size="sm"
              variant={effectiveLocalTools ? "secondary" : "ghost"}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-xs">
                <EntityKindIcon className="size-3.5 shrink-0" kind="folder" />
                <TruncatedText>
                  {t("chat.consult.allowLocalTools")}
                </TruncatedText>
              </span>
              {effectiveLocalTools && (
                <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
              )}
            </Button>
            {effectiveLocalTools && linkedFolders.length > 0 && (
              <div className="flex flex-wrap gap-1 px-1">
                <Button
                  aria-pressed={effectiveFolderId === undefined}
                  onClick={() => handleSelectFolder(undefined)}
                  size="xs"
                  variant={
                    effectiveFolderId === undefined ? "secondary" : "ghost"
                  }
                >
                  {t("chat.consult.attachedFilesOnly")}
                </Button>
                {linkedFolders.map((folder) => (
                  <Button
                    aria-pressed={effectiveFolderId === folder.id}
                    key={folder.id}
                    onClick={() => handleSelectFolder(folder.id)}
                    size="xs"
                    variant={
                      effectiveFolderId === folder.id ? "secondary" : "ghost"
                    }
                  >
                    <TruncatedText>{folder.name}</TruncatedText>
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="border-border text-muted-foreground text-2xs border-t pt-2">
          {footerHint}
        </div>
      </PopoverPopup>
    </Popover>
  );
};
