import { lazy, Suspense, useId, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { documentFormat } from "@stll/api-contract/document-format";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Skeleton } from "@stll/ui/skeleton";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";

import { DocumentIcon } from "@/components/document-icon";
import { SearchHitIcon } from "@/components/search-dialog-results";
import {
  getEntityLocation,
  getRecentFilePreviewDateVisibility,
  getRecentFilePreviewHit,
} from "@/components/search-dialog.logic";
import {
  EMPTY_SEARCH_PREVIEW_LOCATOR_CANDIDATES,
  KIND_TRANSLATION_KEYS,
  SEARCH_PREVIEW_COLUMN_CLASS_NAME,
  SEARCH_PREVIEW_CONTENT_CLASS_NAME,
} from "@/components/search-dialog.shared";
import { SearchMatterPreview } from "@/components/search-matter-preview";
import { useFormatter } from "@/i18n/formatting-context";
import type { GlobalSearchHit } from "@/lib/api-contract";
import { detached } from "@/lib/detached";
import {
  recentFilePreviewFieldOptions,
  searchPreviewOptions,
} from "@/lib/search";
import type { RecentFileWithIdentity } from "@/lib/search-recents";
import { searchTextQueryKey } from "@/lib/search-text";
import {
  getEmailSearchPreviewTarget,
  getNativeSearchDocumentPreviewTarget,
  getSearchHighlightText,
  getSearchHitExcerpt,
  getSearchPreviewDate,
  getSearchPreviewRenderContent,
  getSearchPreviewTarget,
  normalizeSearchQuery,
  selectAuthorizedSearchPreviewData,
} from "@/lib/search.logic";

const NativeDocumentPreview = lazy(async () => {
  const { SearchDocumentPreview } =
    await import("@/components/search-document-preview");
  return { default: SearchDocumentPreview };
});

const ChatPreview = lazy(async () => {
  const { SearchChatPreview } =
    await import("@/components/search-chat-preview");
  return { default: SearchChatPreview };
});

// The same email HTML viewer the inspector renders, so an email previews as
// a message, not as extracted text.
const EmailPreview = lazy(async () => {
  const { EmailHtmlViewer } =
    await import("@/components/inspector/email-html-viewer");
  return { default: EmailHtmlViewer };
});

const ignoreSearchPreviewAttachment = (): undefined => undefined;

type SearchPreviewPanelProps = {
  dateVisibility?: "hide" | "show" | undefined;
  hit: GlobalSearchHit;
  locationModifierHeld?: boolean | undefined;
  organizationId: string;
  previewLocatorCandidates?: readonly string[] | undefined;
  query: string;
  userId: string;
  onOpen: (hit: GlobalSearchHit) => void;
};

type RecentFilePreviewPanelProps = {
  file: RecentFileWithIdentity;
  locationModifierHeld?: boolean | undefined;
  onOpen: () => void;
  organizationId: string;
  userId: string;
};

type RecentFilePreviewUnavailableProps = {
  reason: "missing" | "request-error";
};

const RecentFilePreviewUnavailable = ({
  reason,
}: RecentFilePreviewUnavailableProps) => {
  const t = useTranslations();
  let message: string;
  switch (reason) {
    case "missing":
      message = t("search.previewUnavailable");
      break;
    case "request-error":
      message = t("common.somethingWentWrong");
      break;
    default: {
      reason satisfies never;
      return panic(`Unhandled reason: ${String(reason)}`);
    }
  }
  return (
    <aside className={SEARCH_PREVIEW_COLUMN_CLASS_NAME}>
      <div className="text-muted-foreground flex flex-1 items-center justify-center px-5 text-center text-sm">
        {message}
      </div>
    </aside>
  );
};

export const RecentFilePreviewPanel = ({
  file,
  locationModifierHeld = false,
  onOpen,
  organizationId,
  userId,
}: RecentFilePreviewPanelProps) => {
  const isNativeDocument =
    file.mimeType === PDF_MIME_TYPE || file.mimeType === DOCX_MIME_TYPE;
  const fieldQuery = useQuery({
    ...recentFilePreviewFieldOptions({
      entityId: file.entityId,
      fileFieldId: file.fileFieldId,
      filePropertyId: file.filePropertyId,
      mimeType: file.mimeType ?? null,
      organizationId,
      userId,
      workspaceId: file.workspaceId,
    }),
    enabled: isNativeDocument,
  });
  if (isNativeDocument && fieldQuery.isPending) {
    return (
      <aside className={SEARCH_PREVIEW_COLUMN_CLASS_NAME}>
        <SearchPagePending />
      </aside>
    );
  }
  if (isNativeDocument && fieldQuery.isError) {
    return <RecentFilePreviewUnavailable reason="request-error" />;
  }
  if (isNativeDocument && fieldQuery.data === null) {
    return <RecentFilePreviewUnavailable reason="missing" />;
  }

  const resolvedFieldId = isNativeDocument
    ? (fieldQuery.data ?? null)
    : (file.fileFieldId ?? null);
  const hit = getRecentFilePreviewHit(file, resolvedFieldId);

  return (
    <SearchPreviewPanel
      dateVisibility={getRecentFilePreviewDateVisibility(file)}
      hit={hit}
      locationModifierHeld={locationModifierHeld}
      onOpen={onOpen}
      organizationId={organizationId}
      query=""
      userId={userId}
    />
  );
};

export const SearchPreviewPanel = ({
  dateVisibility = "show",
  hit,
  locationModifierHeld = false,
  organizationId,
  previewLocatorCandidates = EMPTY_SEARCH_PREVIEW_LOCATOR_CANDIDATES,
  query,
  userId,
  onOpen,
}: SearchPreviewPanelProps) => {
  const t = useTranslations();
  const headingId = useId();

  return (
    <aside
      aria-labelledby={headingId}
      className={SEARCH_PREVIEW_COLUMN_CLASS_NAME}
    >
      <h2 className="sr-only" id={headingId}>
        {t("common.preview")}
      </h2>
      <SearchPreviewContent
        dateVisibility={dateVisibility}
        hit={hit}
        key={`${hit.type}:${hit.id}:${hit.updatedAt}:${normalizeSearchQuery(query)}`}
        locationModifierHeld={locationModifierHeld}
        onOpen={onOpen}
        organizationId={organizationId}
        previewLocatorCandidates={previewLocatorCandidates}
        query={query}
        userId={userId}
      />
    </aside>
  );
};

type SearchPreviewContentProps = {
  dateVisibility: "hide" | "show";
  hit: GlobalSearchHit;
  locationModifierHeld: boolean;
  organizationId: string;
  previewLocatorCandidates: readonly string[];
  query: string;
  userId: string;
  onOpen: (hit: GlobalSearchHit) => void;
};

const SearchPreviewContent = ({
  dateVisibility,
  hit,
  locationModifierHeld,
  organizationId,
  previewLocatorCandidates,
  query,
  userId,
  onOpen,
}: SearchPreviewContentProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [controls, setControls] = useState<HTMLDivElement | null>(null);
  const location =
    hit.type === "contact" || hit.type === "case-law" || hit.type === "matter"
      ? null
      : hit.workspaceName;
  const opensLocation =
    locationModifierHeld &&
    location !== null &&
    getEntityLocation(hit) !== null;
  const previewDate =
    dateVisibility === "show" ? getSearchPreviewDate(hit) : null;
  const formattedPreviewDate = previewDate
    ? format.dateTime(new Date(previewDate.value), {
        month: "short",
        year: "numeric",
        ...(previewDate.type === "calendar-date" ? { timeZone: "UTC" } : {}),
      })
    : null;

  return (
    <>
      <div className="@container shrink-0 border-b px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchHitIcon hit={hit} />
          <div className="min-w-0 flex-[1_1_12rem]">
            <TruncatedText
              className="text-sm font-medium"
              lines={2}
              render={<BidiText as="p" />}
            >
              {hit.type === "task" ? (
                <TaskName name={hit.title} />
              ) : (
                hit.title || hit.id
              )}
            </TruncatedText>
            <TruncatedText
              className="text-muted-foreground mt-0.5 text-xs"
              render={<p />}
            >
              <BidiText>{t(KIND_TRANSLATION_KEYS[hit.type])}</BidiText>
              {location && (
                <>
                  <span aria-hidden="true">{" · "}</span>
                  <BidiText>{location}</BidiText>
                </>
              )}
              {formattedPreviewDate && (
                <>
                  <span aria-hidden="true">{" · "}</span>
                  <BidiText>{formattedPreviewDate}</BidiText>
                </>
              )}
            </TruncatedText>
          </div>
          <div
            className="flex flex-wrap items-center gap-2"
            ref={setControls}
          />
          <Button
            className="min-w-0 shrink-0"
            onClick={() => {
              onOpen(hit);
            }}
            size="sm"
            variant="outline"
          >
            {opensLocation ? (
              <TruncatedText className="max-w-48">
                {t.rich("search.openMatter", {
                  bdi: (chunks) => <BidiText>{chunks}</BidiText>,
                  name: location,
                })}
              </TruncatedText>
            ) : (
              t("common.open")
            )}
          </Button>
        </div>
      </div>
      <SearchPreviewBody
        controls={controls}
        hit={hit}
        organizationId={organizationId}
        previewLocatorCandidates={previewLocatorCandidates}
        query={query}
        userId={userId}
      />
    </>
  );
};

type SearchPreviewBodyProps = { controls: HTMLDivElement | null } & Pick<
  SearchPreviewContentProps,
  "hit" | "organizationId" | "previewLocatorCandidates" | "query" | "userId"
>;

const SearchPreviewBody = (props: SearchPreviewBodyProps) => {
  const { hit } = props;
  const searchText = getSearchHighlightText({
    headline: hit.headline,
    previewLocatorCandidates: props.previewLocatorCandidates,
    query: props.query,
  });
  const emailPreviewTarget = getEmailSearchPreviewTarget(hit);
  if (hit.type === "matter") {
    return <SearchMatterPreview workspaceId={hit.workspaceId} />;
  }
  if (emailPreviewTarget) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Suspense fallback={<SearchTextPreviewSkeleton />}>
          <EmailPreview
            entityId={emailPreviewTarget.entityId}
            fieldId={emailPreviewTarget.fieldId}
            key={emailPreviewTarget.fieldId}
            onOpenAttachment={ignoreSearchPreviewAttachment}
            workspaceId={emailPreviewTarget.workspaceId}
          />
        </Suspense>
      </div>
    );
  }
  const nativePreviewTarget = getNativeSearchDocumentPreviewTarget(hit);
  if (nativePreviewTarget) {
    return (
      <div className="min-h-0 flex-1 overflow-hidden">
        <Suspense fallback={<SearchPagePending />}>
          <NativeDocumentPreview
            controls={props.controls}
            fallback={<SearchPagePending />}
            key={`${hit.id}:${searchTextQueryKey(searchText)}`}
            noMatchFallback={<SearchTextPreview {...props} />}
            searchText={searchText}
            target={nativePreviewTarget}
          />
        </Suspense>
      </div>
    );
  }
  if (
    hit.type === "document" &&
    documentFormat(hit.mimeType, hit.title).kind === "zip"
  ) {
    return <PreviewUnavailable hit={hit} />;
  }
  return <SearchTextPreview {...props} />;
};

const PreviewUnavailable = ({
  hit,
}: {
  hit: { mimeType?: string | null | undefined; title: string };
}) => {
  const t = useTranslations();
  return (
    <div className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-sm">
      <DocumentIcon
        className="size-12"
        mimeType={hit.mimeType}
        fileName={hit.title}
      />
      {t("search.previewUnavailable")}
    </div>
  );
};

const SearchPagePending = () => (
  <div
    aria-hidden="true"
    className="document-preview-surface h-full overflow-hidden p-3"
  >
    <div className="bg-background animate-in fade-in-0 fill-mode-backwards animation-delay-150 animation-duration-150 mx-auto aspect-[210/297] w-full space-y-3 rounded-sm border p-12 motion-reduce:animate-none">
      <Skeleton className="mb-8 h-5 w-2/3" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-11/12" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  </div>
);

const SearchTextPreview = ({
  hit,
  organizationId,
  previewLocatorCandidates,
  query,
  userId,
}: SearchPreviewBodyProps) => {
  const t = useTranslations();
  const searchText = getSearchHighlightText({
    headline: hit.headline,
    previewLocatorCandidates,
    query,
  });
  const target = getSearchPreviewTarget(hit);
  const { data, isError, isFetching, refetch } = useQuery(
    searchPreviewOptions({
      organizationId,
      query,
      excerpt:
        hit.type === "case-law" ? getSearchHitExcerpt(hit.headline) : undefined,
      resultId: target.resultId,
      type: target.type,
      updatedAt: hit.updatedAt,
      userId,
    }),
  );
  const authorizedData = selectAuthorizedSearchPreviewData({ data, isError });
  if (
    hit.type === "document" &&
    authorizedData &&
    "content" in authorizedData &&
    !authorizedData.content.trim()
  ) {
    return <PreviewUnavailable hit={hit} />;
  }
  const renderContent = authorizedData
    ? getSearchPreviewRenderContent(authorizedData)
    : null;

  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5"
      data-slot="search-preview-scroll-area"
    >
      {!isError && authorizedData === undefined && (
        <div className="space-y-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="mt-6 h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </div>
      )}
      {isError && (
        <div className="flex min-h-48 flex-col items-center justify-center gap-3">
          <p className="text-muted-foreground text-sm">
            {t("common.somethingWentWrong")}
          </p>
          <Button
            disabled={isFetching}
            disabledReason={t("common.loading")}
            onClick={() => {
              detached(refetch(), "search-dialog.refetch");
            }}
            size="sm"
            variant="outline"
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {renderContent?.type === "beginning-only" && (
        <p className="text-muted-foreground mb-3 text-sm">
          {t("search.previewBeginningOnly")}
        </p>
      )}
      {(renderContent?.type === "plain-text" ||
        renderContent?.type === "beginning-only") && (
        <div
          className={SEARCH_PREVIEW_CONTENT_CLASS_NAME}
          dir={contentDir(renderContent.directionText)}
        >
          {renderContent.text}
        </div>
      )}
      {renderContent?.type === "chat-messages" && (
        <Suspense fallback={<SearchTextPreviewSkeleton />}>
          <ChatPreview
            messages={renderContent.messages}
            searchText={searchText}
          />
        </Suspense>
      )}
      {renderContent?.type === "highlighted-html" && (
        <div
          className={SEARCH_PREVIEW_CONTENT_CLASS_NAME}
          dir={contentDir(renderContent.directionText)}
          dangerouslySetInnerHTML={{
            // safe-html: preview content is server-escaped before the trusted <mark> tags are inserted
            __html: renderContent.html,
          }}
        />
      )}
    </div>
  );
};

const SearchTextPreviewSkeleton = () => (
  <div className="space-y-3">
    <Skeleton className="h-12 w-4/5" />
    <Skeleton className="ms-auto h-16 w-3/4" />
    <Skeleton className="h-20 w-11/12" />
  </div>
);
