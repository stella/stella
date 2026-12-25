import { Fragment } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import type { UseMutationResult } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isEntityKind } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { CommandItem } from "@stll/ui/command";
import { DocumentIdentityBadge } from "@stll/ui/document-identity-badge";
import {
  AiActionIcon,
  HistoryIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  UserIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { MatterIcon } from "@stll/ui/matter-icon";
import { MenuSection } from "@stll/ui/menu-section";
import { TaskName } from "@stll/ui/task-name";
import { SEARCH_HIT_DESCENDANT_MARK_CLASS } from "@stll/ui/text-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DocumentIcon } from "@/components/document-icon";
import {
  compactMeta,
  KIND_TRANSLATION_KEYS,
} from "@/components/search-dialog.shared";
import Tooltip from "@/components/tooltip";
import { UserIdentity } from "@/components/user-avatar";
import {
  DocumentExtractionStatus,
  readDocumentProcessingStatus,
} from "@/components/workspaces/document-extraction-status";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { fileHasThumbnail } from "@/components/workspaces/entity-utils";
import type { ResolvedCommandAction } from "@/features/command-palette/hooks/use-command-actions";
import { useFormatHotkey } from "@/hooks/use-hydration-safe-hotkey-platform";
import { useFormatter } from "@/i18n/formatting-context";
import type { api } from "@/lib/api";
import type { GlobalSearchHit } from "@/lib/api-contract";
import type { ActionDescriptor } from "@/lib/organization/feature-access/action-capabilities.logic";
import {
  CapabilityAction,
  CapabilityActionChrome,
} from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { resolveRecentFilePreviewFieldId } from "@/lib/search";
import type { SearchAISummaryParams } from "@/lib/search";
import type {
  RecentFileWithIdentity,
  RecentSearch,
} from "@/lib/search-recents";
import { useQueryViewError } from "@/lib/use-query-view";
import { entityOptions } from "@/lib/workspaces/queries/entities";

type SearchSummaryData = NonNullable<
  Awaited<ReturnType<typeof api.search.summary.post>>["data"]
>;

const CONTINUE_IN_CHAT_ACTION = {
  capability: "ai",
  actionKind: "chat.send",
} as const satisfies ActionDescriptor;

type SearchSummaryItemProps = {
  summarizeMutation: UseMutationResult<
    SearchSummaryData,
    Error,
    SearchAISummaryParams
  >;
  isOpeningChat: boolean;
  onClick: () => void;
  onOpenChat: () => void;
  onCitationClick: (citationId: string) => void;
};

type CommandActionItemProps = {
  action: ResolvedCommandAction;
  onSelect: (actionId: string) => void;
};

/** An action row on the blank search screen; results never list actions. */
export const CommandActionItem = ({
  action,
  onSelect,
}: CommandActionItemProps) => {
  const Icon = action.icon;
  const formatHotkey = useFormatHotkey();
  return (
    <CapabilityAction action={action} surface="control">
      {(capabilityProps) => (
        <Button
          data-command-action-id={action.id}
          data-search-empty-row=""
          onClick={() => onSelect(action.id)}
          size="row"
          variant="ghost"
          {...capabilityProps}
        >
          <Icon className="text-muted-foreground size-4 shrink-0" />
          <TruncatedText className="flex-1">{action.title}</TruncatedText>
          {/* A shortcut hint means nothing without a keyboard, so a
              touch-first device drops it. */}
          {action.hotkey && (
            <kbd className="bg-muted text-muted-foreground text-3xs pointer-events-none inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border px-1.5 font-medium select-none pointer-coarse:hidden">
              {formatHotkey(action.hotkey)}
            </kbd>
          )}
        </Button>
      )}
    </CapabilityAction>
  );
};

export const SearchSummaryItem = ({
  isOpeningChat,
  summarizeMutation,
  onClick,
  onOpenChat,
  onCitationClick,
}: SearchSummaryItemProps) => {
  const t = useTranslations();
  const { isPending, isError, isSuccess, data } = summarizeMutation;

  if (!isSuccess) {
    let title = t("search.summaryAction");
    let body = t("search.summaryPrompt");
    if (isPending) {
      title = t("search.summaryLoading");
    } else if (isError) {
      title = t("search.summaryError");
      body = t("search.summaryRetry");
    }

    return (
      <CapabilityAction
        action={{ capability: "ai", actionKind: "search.summarize" }}
        surface="control"
      >
        {(capabilityProps) => (
          <Button
            layout="wrap"
            className="mb-2 w-full gap-3 rounded-md px-2.5 py-2.5"
            disabled={isPending}
            disabledReason={t("search.summaryLoading")}
            onClick={onClick}
            variant={isError ? "destructive-outline" : "outline"}
            {...capabilityProps}
          >
            <span className="bg-background text-foreground mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border">
              {isPending ? (
                <Loader className="size-3.5" size="sm" variant="decorative" />
              ) : (
                <AiActionIcon className="size-3.5" />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <TruncatedText className="text-sm font-medium">
                {title}
              </TruncatedText>
              <TruncatedText
                className="text-muted-foreground text-xs font-normal"
                lines={2}
              >
                {body}
              </TruncatedText>
            </span>
          </Button>
        )}
      </CapabilityAction>
    );
  }

  return (
    <div
      className="border-border bg-background mb-2 w-full rounded-md border px-2.5 py-2.5 text-start shadow-xs"
      data-slot="search-summary"
    >
      <div className="flex w-full items-start gap-3 text-start">
        <span className="bg-background text-foreground mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border">
          <AiActionIcon className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <TruncatedText className="text-sm font-medium">
            {data.title}
          </TruncatedText>
          <span className="text-muted-foreground block text-xs font-normal whitespace-pre-line">
            <SummaryBody
              citations={data.citations}
              onCitationClick={onCitationClick}
              text={data.summary}
            />
          </span>
        </span>
      </div>
      <CapabilityActionChrome action={CONTINUE_IN_CHAT_ACTION}>
        <div className="border-border/70 mt-2 border-t pt-2">
          <CapabilityAction action={CONTINUE_IN_CHAT_ACTION} surface="control">
            {(capabilityProps) => (
              <Button
                aria-busy={isOpeningChat || undefined}
                className="h-auto gap-2 px-1.5 py-1"
                disabled={isOpeningChat}
                disabledReason={t("chat.openingChat")}
                onClick={onOpenChat}
                size="sm"
                variant="ghost"
                {...capabilityProps}
              >
                {isOpeningChat ? (
                  <Loader className="size-3.5" size="sm" variant="decorative" />
                ) : (
                  <MessageSquareIcon className="size-3.5" />
                )}
                {t("search.continueInChat")}
              </Button>
            )}
          </CapabilityAction>
        </div>
      </CapabilityActionChrome>
    </div>
  );
};

type SummaryBodyProps = {
  text: string;
  citations: SearchSummaryData["citations"];
  onCitationClick: (citationId: string) => void;
};

const CITATION_RE = /\[(?<number>\d+)\]/gu;

const SummaryBody = ({
  citations,
  onCitationClick,
  text,
}: SummaryBodyProps) => {
  const citationByNumber = new Map(
    citations.map((citation) => [citation.number, citation]),
  );
  const parts: ReactNode[] = [];
  let cursor = 0;

  for (const match of text.matchAll(CITATION_RE)) {
    const start = match.index;
    const numberText = match.groups?.["number"];
    const number = numberText ? Number(numberText) : Number.NaN;
    const citation = citationByNumber.get(number);
    if (start > cursor) {
      parts.push(text.slice(cursor, start));
    }
    if (citation) {
      parts.push(
        <Tooltip
          content={`${citation.title}\n${citation.reason}`}
          key={`${citation.id}-${start}`}
          render={
            <Button
              className="mx-0.5"
              onClick={(event) => {
                event.stopPropagation();
                onCitationClick(citation.id);
              }}
              variant="plain"
            >
              <span className="text-foreground hover:bg-muted rounded-sm px-1 font-medium">
                [{citation.number}]
              </span>
            </Button>
          }
        />,
      );
    } else {
      parts.push(match[0]);
    }
    cursor = start + match[0].length;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
};

type SearchRecentsProps = {
  recentSearches: RecentSearch[];
  recentFiles: RecentFileWithIdentity[];
  onSearchClick: (recent: RecentSearch) => void;
  onFileClick: (file: RecentFileWithIdentity) => void;
  onFilePreview: (file: RecentFileWithIdentity) => void;
  previewedFileId: string | null;
};

export const SearchRecents = ({
  recentSearches,
  recentFiles,
  onSearchClick,
  onFileClick,
  onFilePreview,
  previewedFileId,
}: SearchRecentsProps) => {
  const t = useTranslations();
  const hasRecents = recentSearches.length > 0 || recentFiles.length > 0;
  if (!hasRecents) {
    return (
      <div className="flex h-full items-center justify-center px-4 py-8">
        <p className="text-muted-foreground text-sm">
          {t("search.emptyState")}
        </p>
      </div>
    );
  }
  return (
    <>
      {recentSearches.length > 0 && (
        <MenuSection title={t("search.recentSearches")}>
          {recentSearches.map((recent) => (
            <Button
              data-search-empty-row=""
              key={recent.query}
              onClick={() => onSearchClick(recent)}
              size="row"
              variant="ghost"
            >
              <HistoryIcon className="text-muted-foreground size-4 shrink-0" />
              <TruncatedText>{recent.query}</TruncatedText>
            </Button>
          ))}
        </MenuSection>
      )}
      {recentFiles.length > 0 && (
        <MenuSection title={t("search.recentlyOpenedFiles")}>
          {recentFiles.map((file) => (
            <Button
              aria-current={
                previewedFileId === file.entityId ? "true" : undefined
              }
              data-previewing={previewedFileId === file.entityId}
              data-search-empty-row=""
              key={file.entityId}
              onFocus={() => onFilePreview(file)}
              onClick={() => {
                onFileClick(file);
              }}
              onPointerEnter={() => onFilePreview(file)}
              size="row"
              variant={
                previewedFileId === file.entityId ? "secondary" : "ghost"
              }
            >
              <RecentFileIcon file={file} />
              <span className="min-w-0 flex-1">
                <TruncatedText render={<BidiText as="span" />}>
                  {file.title}
                </TruncatedText>
                <TruncatedText
                  className="text-muted-foreground text-xs"
                  render={<BidiText as="span" />}
                >
                  {file.workspaceName}
                </TruncatedText>
              </span>
            </Button>
          ))}
        </MenuSection>
      )}
    </>
  );
};

type SearchResultItemProps = {
  hit: GlobalSearchHit;
  index: number;
  resultNumber: number;
  onClick: (
    hit: GlobalSearchHit,
    options?: { locationModifier?: boolean },
  ) => void;
};

export const SearchResultItem = ({
  hit,
  index,
  resultNumber,
  onClick,
}: SearchResultItemProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const formatted = format.dateTime(new Date(hit.updatedAt), {
    month: "short",
    year: "numeric",
  });
  let editorMeta: { image: string | null; name: string } | null = null;
  if (hit.type === "document" && hit.lastEditedByName) {
    editorMeta = {
      image: hit.lastEditedByImage,
      name: hit.lastEditedByName,
    };
  }
  let meta: readonly string[];
  if (hit.type === "contact") {
    meta = [t(KIND_TRANSLATION_KEYS[hit.type])];
  } else if (hit.type === "case-law") {
    meta = [];
  } else if (hit.type === "matter" || hit.type === "chat") {
    meta = compactMeta([hit.workspaceName, formatted]);
  } else {
    meta = compactMeta([
      hit.workspaceName,
      formatted,
      hit.type === "document" ? null : hit.lastEditedByName,
    ]);
  }
  return (
    <CommandItem
      className="h-auto w-full items-start justify-start gap-3 px-2 py-2 text-start whitespace-normal sm:h-auto"
      index={index}
      onClick={(event) =>
        onClick(hit, { locationModifier: event.metaKey || event.ctrlKey })
      }
      value={hit}
    >
      <SearchHitIcon hit={hit} />
      <div className="min-w-0 flex-1">
        <TruncatedText className="text-sm font-medium" render={<p />}>
          {hit.type === "task" ? (
            <TaskName name={hit.title} />
          ) : (
            <BidiText>{hit.title || hit.id}</BidiText>
          )}
        </TruncatedText>
        {(meta.length > 0 || editorMeta) && (
          <div className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs">
            {meta.length > 0 ? (
              <TruncatedText>
                {meta.map((part, position) => (
                  <Fragment key={part}>
                    {position > 0 ? " · " : null}
                    <BidiText>{part}</BidiText>
                  </Fragment>
                ))}
              </TruncatedText>
            ) : null}
            {editorMeta ? (
              <>
                {meta.length > 0 ? <span className="shrink-0">·</span> : null}
                <UserIdentity
                  as="span"
                  avatarClassName="size-4 shrink-0 text-[0.5rem]"
                  avatarFallbackClassName="text-[0.5rem]"
                  className="gap-1.5"
                  image={editorMeta.image}
                  name={editorMeta.name}
                  nameClassName="text-xs font-normal"
                />
              </>
            ) : null}
          </div>
        )}
        {hit.headline && (
          <TruncatedText
            dangerouslySetInnerHTML={{
              // safe-html: server-escaped + <mark>-highlighted by escapeAndHighlight() in the global search mappers
              __html: hit.headline,
            }}
            hint={false}
            lines={2}
            render={
              <p
                className={cn(
                  "text-muted-foreground mt-0.5 text-xs font-normal",
                  SEARCH_HIT_DESCENDANT_MARK_CLASS,
                )}
              />
            }
          />
        )}
      </div>
      {isEntityKind(hit.type) ? (
        <DocumentExtractionStatus
          processingStatus={readDocumentProcessingStatus(hit)}
        />
      ) : null}
      <span className="text-muted-foreground mt-0.5 shrink-0 px-1 text-xs tabular-nums">
        {resultNumber}
      </span>
    </CommandItem>
  );
};

export const RecentFileIcon = ({ file }: { file: RecentFileWithIdentity }) => {
  if (file.documentIdentity !== undefined) {
    return (
      <DocumentIdentityBadge
        identity={file.documentIdentity}
        title={file.title}
      />
    );
  }
  return <RecentFileTypeIcon file={file} />;
};

const RecentFileTypeIcon = ({ file }: { file: RecentFileWithIdentity }) => {
  // Recents store identifiers, not thumbnail availability. Observe metadata
  // already loaded by the file view without fetching every recent on open.
  const entityQuery = useQuery({
    ...entityOptions(file.workspaceId, file.entityId),
    enabled: false,
  });
  const entityView = queryView(entityQuery);
  useQueryViewError(entityView, "RecentFileTypeIcon:query");
  const entity = entityView.type === "items" ? entityView.items : undefined;
  const fieldId = entity
    ? resolveRecentFilePreviewFieldId({
        fields: entity.fields,
        fileFieldId: file.fileFieldId,
        filePropertyId: file.filePropertyId,
        mimeType: file.mimeType ?? null,
      })
    : null;
  const field = entity?.fields.find((candidate) => candidate.id === fieldId);
  const content = field?.content.type === "file" ? field.content : null;
  const mimeType = content?.mimeType ?? file.mimeType;
  if (!mimeType) {
    return (
      <DocumentIdentityBadge
        identity={{ kind: "unknown" }}
        title={file.title}
      />
    );
  }
  return (
    <DocumentIcon
      className="text-muted-foreground size-4 shrink-0"
      mimeType={mimeType}
      thumbnail={
        field && content && mimeType.startsWith("image/")
          ? {
              fieldId: field.id,
              workspaceId: file.workspaceId,
              hasThumbnail: fileHasThumbnail(content),
            }
          : undefined
      }
    />
  );
};

const NON_ENTITY_KIND_ICONS = {
  contact: UserIcon,
  chat: MessagesSquareIcon,
} as const;

export const SearchHitIcon = ({ hit }: { hit: GlobalSearchHit }) => {
  switch (hit.type) {
    case "document":
    case "folder":
    case "task":
    case "message":
    case "link":
      return (
        <EntityKindIcon
          className="text-muted-foreground mt-0.5 size-4 shrink-0"
          kind={hit.type}
          mimeType={hit.mimeType}
        />
      );
    case "matter":
      return (
        <MatterIcon
          className="mt-0.5 size-4 shrink-0"
          matter={{ id: hit.workspaceId, color: hit.color, name: hit.title }}
        />
      );
    case "case-law":
      return (
        <DocumentIdentityBadge
          identity={{
            kind: "decision",
            courtAbbreviation: hit.courtAbbreviation,
          }}
          title={hit.title}
        />
      );
    case "contact":
    case "chat": {
      const Icon = NON_ENTITY_KIND_ICONS[hit.type];
      return <Icon className="text-muted-foreground mt-0.5 size-4 shrink-0" />;
    }
    default: {
      hit satisfies never;
      return panic(`Unhandled hit: ${String(hit)}`);
    }
  }
};
