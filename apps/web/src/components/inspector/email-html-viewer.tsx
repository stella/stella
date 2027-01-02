import { Fragment, type ReactNode, useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  EMAIL_HEADER_CITATION_ID,
  type EmailAttachmentDescriptor,
  type EmailHeaderCitationId,
} from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { formatFileSize } from "@stll/ui/file-size";
import { AlertTriangleIcon, PaperclipIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { textMarkClass } from "@stll/ui/text-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { DocumentIcon } from "@/components/document-icon";
import { framePart } from "@/components/frame-part";
import {
  EMAIL_CHAT_HOST,
  EMAIL_CHAT_MODE,
  EMAIL_VIEWER_LAYOUT,
  type EmailBodyFoldLabels,
  type EmailChatHost,
  type EmailChatMode,
  type EmailResolvedChatMode,
  type EmailViewerLayout,
  getEmailBodyFrameHeight,
  getEmailFileChatContext,
  localizeEmailBodyHtml,
  parseEmailDate,
} from "@/components/inspector/email-html-viewer.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useVisibleData } from "@/lib/errors/use-visible-data";
import {
  EMAIL_CITATION_SCROLL_EVENT,
  isEmailCitationTargetDetail,
  isKnownEmailCitationTarget,
  registerEmailCitationBlocks,
} from "@/lib/files/email-citations";
import { EMAIL_BODY_FOLD_KIND } from "@/lib/files/email-preview";
import { emailHtmlPreviewOptions } from "@/lib/files/queries";
import { revealEnclosingDisclosures } from "@/lib/platform/reveal-disclosures";
import { formatFullTimestamp } from "@/lib/relative-time";

// Only a certified email needs its envelope; other emails never load it.
const CertifiedEmailEnvelope = framePart(async () => {
  const m =
    await import("@/features/correspondence/certified-email/certified-email-envelope");
  return { default: m.CertifiedEmailEnvelope };
}, "inline");

/** A header field a citation points at wears the active text mark. */
const ACTIVE_CITATION_CLASS = textMarkClass({
  variant: "fill",
  tone: "warning",
  state: "active",
});

type EmailHtmlViewerProps = {
  fieldId: string;
  layout?: EmailViewerLayout;
  workspaceId: string;
} & (
  | {
      entityId: string;
      onOpenAttachment: (attachmentId: string | null) => void;
      onOpenPart?: undefined;
      part?: undefined;
    }
  | {
      entityId?: undefined;
      onOpenAttachment?: undefined;
      /** Opens an attachment, a part of the file in turn, as listed. */
      onOpenPart: (attachment: EmailAttachmentDescriptor) => void;
      /**
       * An email that is a part of the file (a mailbox's message), shown the
       * same way, its attachments opening by their paths through it.
       * Citations point at a document's own email, never at a part.
       */
      part: string;
    }
);

type EmailFileViewerBaseProps = EmailHtmlViewerProps & {
  entityId: string;
  fileName: string;
  overlayActivation?: (typeof FILE_CHAT_OVERLAY_ACTIVATION)[keyof typeof FILE_CHAT_OVERLAY_ACTIVATION];
  chatHost?: EmailChatHost;
};

type EmailFileViewerProps = EmailFileViewerBaseProps &
  (
    | {
        chatMode: EmailResolvedChatMode;
      }
    | {
        chatMode: typeof EMAIL_CHAT_MODE.resolutionError;
        onRetryChatResolution: () => void;
      }
  );

export const EmailFileViewer = (props: EmailFileViewerProps) => {
  const {
    chatMode,
    entityId,
    fieldId,
    fileName,
    onOpenAttachment,
    overlayActivation = FILE_CHAT_OVERLAY_ACTIVATION.active,
    chatHost = EMAIL_CHAT_HOST.self,
    workspaceId,
  } = props;
  const isContextual = chatMode === EMAIL_CHAT_MODE.contextual;
  const content = (
    <>
      <EmailHtmlViewer
        entityId={entityId}
        fieldId={fieldId}
        layout={
          isContextual
            ? EMAIL_VIEWER_LAYOUT.contextualChat
            : EMAIL_VIEWER_LAYOUT.standard
        }
        onOpenAttachment={onOpenAttachment}
        workspaceId={workspaceId}
      />
      {chatMode === EMAIL_CHAT_MODE.resolutionError ? (
        <EmailChatResolutionAlert onRetry={props.onRetryChatResolution} />
      ) : null}
    </>
  );

  if (chatHost === EMAIL_CHAT_HOST.parent) {
    return content;
  }

  return (
    <EmailViewerWithAI
      chatMode={chatMode}
      entityId={entityId}
      fieldId={fieldId}
      fileName={fileName}
      overlayActivation={overlayActivation}
      workspaceId={workspaceId}
    >
      {content}
    </EmailViewerWithAI>
  );
};

export const EmailChatResolutionAlert = ({
  onRetry,
}: {
  onRetry: () => void;
}) => {
  const t = useTranslations();
  return (
    <div
      className="bg-background flex shrink-0 items-center justify-center gap-2 border-t p-2"
      role="alert"
    >
      <span className="text-muted-foreground text-sm">
        {t("common.somethingWentWrong")}
      </span>
      <Button onClick={onRetry} size="sm" variant="outline">
        {t("common.tryAgain")}
      </Button>
    </div>
  );
};

export const EmailViewerWithAI = ({
  chatMode,
  children,
  entityId,
  fieldId,
  fileName,
  overlayActivation,
  workspaceId,
}: {
  chatMode: EmailChatMode;
  children: ReactNode;
  entityId: string;
  fieldId: string;
  fileName: string;
  overlayActivation: (typeof FILE_CHAT_OVERLAY_ACTIVATION)[keyof typeof FILE_CHAT_OVERLAY_ACTIVATION];
  workspaceId: string;
}) => {
  const isContextual = chatMode === EMAIL_CHAT_MODE.contextual;
  const fileChatContext = isContextual
    ? getEmailFileChatContext({
        entityId,
        fieldId,
        fileName,
        workspaceId,
      })
    : { activeFile: undefined, workspaceId };

  return (
    <FileViewerWithAI
      {...fileChatContext}
      className="flex min-h-0 flex-1 flex-col"
      overlayActivation={
        isContextual ? overlayActivation : FILE_CHAT_OVERLAY_ACTIVATION.deferred
      }
    >
      {children}
    </FileViewerWithAI>
  );
};

export const EmailHtmlViewer = ({
  entityId,
  fieldId,
  layout = EMAIL_VIEWER_LAYOUT.standard,
  onOpenAttachment,
  onOpenPart,
  part,
  workspaceId,
}: EmailHtmlViewerProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const articleRef = useRef<HTMLElement>(null);
  const bodyFrameRef = useRef<HTMLIFrameElement>(null);
  const bodyResizeObserverRef = useRef<ResizeObserver | null>(null);
  const [activeCitationBlockId, setActiveCitationBlockId] = useState<
    string | null
  >(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const previewQuery = useQuery(
    emailHtmlPreviewOptions({ workspaceId, fieldId, part }),
  );
  const preview = useVisibleData(
    emailHtmlPreviewOptions({ workspaceId, fieldId, part }).queryKey,
    previewQuery,
  );

  useMountEffect(() => () => {
    bodyResizeObserverRef.current?.disconnect();
  });

  useExternalSyncEffect(() => {
    if (preview === undefined || entityId === undefined) {
      return undefined;
    }
    return registerEmailCitationBlocks({
      blockIds: preview.citationBlocks.map(({ id }) => id),
      entityId,
      fieldId,
    });
  }, [entityId, fieldId, preview]);

  useExternalSyncEffect(() => {
    if (entityId === undefined) {
      return undefined;
    }
    const handleCitation = (event: Event): void => {
      if (!("detail" in event) || !isEmailCitationTargetDetail(event.detail)) {
        return;
      }
      const { detail } = event;
      if (
        detail.entityId !== entityId ||
        detail.fieldId !== fieldId ||
        !isKnownEmailCitationTarget(detail)
      ) {
        return;
      }
      setActiveCitationBlockId(detail.blockId);
      scrollToEmailCitation({
        article: articleRef.current,
        blockId: detail.blockId,
        bodyFrame: bodyFrameRef.current,
      });
    };
    window.addEventListener(EMAIL_CITATION_SCROLL_EVENT, handleCitation);
    return () => {
      window.removeEventListener(EMAIL_CITATION_SCROLL_EVENT, handleCitation);
    };
  }, [entityId, fieldId]);

  if (previewQuery.isPending) {
    return (
      <div
        aria-label={t("common.loading")}
        className="bg-muted-subtle flex min-h-0 flex-1 flex-col gap-2 p-3"
        role="status"
      >
        <Skeleton className="h-24 w-full rounded-sm" />
        <Skeleton className="min-h-0 flex-1 rounded-sm" />
      </div>
    );
  }

  if (preview === undefined) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        role="alert"
      >
        <AlertTriangleIcon className="text-muted-foreground size-8" />
        <p className="text-muted-foreground text-sm">
          {t("common.somethingWentWrong")}
        </p>
        <Button
          onClick={() => {
            detached(previewQuery.refetch(), "email-html-viewer.refetch");
          }}
          size="sm"
          variant="outline"
        >
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }

  const subject = preview.subject?.trim() || t("emailViewer.noSubject");
  const parsedDate = parseEmailDate(preview.date);
  const formattedDate = parsedDate
    ? formatFullTimestamp(parsedDate)
    : preview.date;
  const hasAdditionalParticipants =
    preview.cc.length > 0 || preview.bcc.length > 0;
  const bodyHtml = localizeEmailBodyHtml({
    bodyFolds: preview.bodyFolds,
    bodyHtml: preview.bodyHtml,
    labels: {
      [EMAIL_BODY_FOLD_KIND.quotedHistory]: {
        hide: t("emailViewer.hideQuotedHistory"),
        show: t("emailViewer.showQuotedHistory"),
      },
      [EMAIL_BODY_FOLD_KIND.signature]: {
        hide: t("emailViewer.hideSignature"),
        show: t("emailViewer.showSignature"),
      },
    } satisfies EmailBodyFoldLabels,
  });

  return (
    <article
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain",
        layout === EMAIL_VIEWER_LAYOUT.contextualChat && "pb-40",
      )}
      ref={articleRef}
    >
      <header className="bg-background shrink-0 border-b px-4 py-3">
        <h1
          className={cn(
            "text-foreground text-base font-semibold text-balance",
            activeCitationBlockId === EMAIL_HEADER_CITATION_ID.subject &&
              ACTIVE_CITATION_CLASS,
          )}
          data-stella-email-anchor={EMAIL_HEADER_CITATION_ID.subject}
        >
          <BidiText as="span">{subject}</BidiText>
        </h1>
        <DetailsGrid className="mt-3" variant="list">
          <EmailParticipantRow
            activeCitationBlockId={activeCitationBlockId}
            citationBlockId={EMAIL_HEADER_CITATION_ID.from}
            label={t("emailViewer.from")}
            values={preview.from ? [preview.from] : []}
          />
          <EmailParticipantRow
            activeCitationBlockId={activeCitationBlockId}
            citationBlockId={EMAIL_HEADER_CITATION_ID.to}
            label={t("emailViewer.to")}
            values={preview.to}
          />
          {formattedDate ? (
            <DetailsItem
              data-stella-email-anchor={EMAIL_HEADER_CITATION_ID.date}
              label={t("common.date")}
            >
              <TruncatedText
                className={cn(
                  activeCitationBlockId === EMAIL_HEADER_CITATION_ID.date &&
                    ACTIVE_CITATION_CLASS,
                )}
              >
                <time dateTime={parsedDate?.toISOString()}>
                  {formattedDate}
                </time>
              </TruncatedText>
            </DetailsItem>
          ) : null}
        </DetailsGrid>
        {hasAdditionalParticipants ? (
          <div className="mt-2 text-xs">
            <Collapsible onOpenChange={setDetailsOpen} open={detailsOpen}>
              <CollapsibleTrigger render={<Button variant="plain" />}>
                <span className="text-muted-foreground hover:text-foreground inline-flex min-h-11 items-center rounded-md py-2 underline-offset-4 hover:underline">
                  {detailsOpen
                    ? t("common.hideDetails")
                    : t("common.showDetails")}
                </span>
              </CollapsibleTrigger>
              {/* Kept in the page while closed, like the native disclosure
                it replaces: find-in-page still reaches a Cc or Bcc name. */}
              <CollapsiblePanel>
                <DetailsGrid variant="list">
                  <EmailParticipantRow
                    activeCitationBlockId={activeCitationBlockId}
                    citationBlockId={EMAIL_HEADER_CITATION_ID.cc}
                    label={t("emailViewer.cc")}
                    values={preview.cc}
                  />
                  <EmailParticipantRow
                    activeCitationBlockId={activeCitationBlockId}
                    citationBlockId={EMAIL_HEADER_CITATION_ID.bcc}
                    label={t("emailViewer.bcc")}
                    values={preview.bcc}
                  />
                </DetailsGrid>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        ) : null}
        {preview.attachments.length > 0 ? (
          <section
            aria-labelledby={`${fieldId}-attachments`}
            className="mt-3 border-t pt-3"
          >
            <h2
              className="text-muted-foreground mb-2 flex items-center gap-1.5 text-xs font-medium"
              id={`${fieldId}-attachments`}
            >
              <PaperclipIcon aria-hidden="true" className="size-3.5" />
              {t("emailViewer.attachments")}
            </h2>
            <ul className="flex flex-wrap gap-1.5">
              {preview.attachments.map((attachment) => (
                <li key={attachment.part}>
                  <Button
                    className="max-w-full"
                    onClick={() => {
                      if (onOpenPart === undefined) {
                        onOpenAttachment(attachment.part);
                      } else {
                        onOpenPart(attachment);
                      }
                    }}
                    variant="plain"
                  >
                    <span className="bg-muted-subtle hover:bg-muted inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border px-2 text-xs">
                      <DocumentIcon
                        className="text-muted-foreground size-4 shrink-0"
                        fileName={
                          attachment.fileName ??
                          t("emailViewer.unnamedAttachment")
                        }
                        mimeType={attachment.mediaType}
                      />
                      <TruncatedText
                        className="max-w-48"
                        render={<BidiText as="span" />}
                      >
                        {attachment.fileName ??
                          t("emailViewer.unnamedAttachment")}
                      </TruncatedText>
                      {attachment.sizeBytes > 0 ? (
                        <span className="text-muted-foreground shrink-0">
                          {formatFileSize(attachment.sizeBytes, format)}
                        </span>
                      ) : null}
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </header>
      {preview.certified ? (
        <div className="shrink-0 border-b p-4">
          <CertifiedEmailEnvelope envelope={preview.certified} />
        </div>
      ) : null}
      <div className="bg-muted-subtle min-w-0 shrink-0 p-2">
        <iframe
          className="bg-background w-full border-0"
          onLoad={(event) => {
            bodyResizeObserverRef.current?.disconnect();
            const frame = event.currentTarget;
            resizeEmailBodyFrame(frame);
            const bodyDocument = frame.contentDocument;
            if (bodyDocument) {
              const resizeObserver = new ResizeObserver(() => {
                resizeEmailBodyFrame(frame);
              });
              resizeObserver.observe(bodyDocument.documentElement);
              resizeObserver.observe(bodyDocument.body);
              bodyResizeObserverRef.current = resizeObserver;
            }
            if (!activeCitationBlockId) {
              return;
            }
            scrollToEmailCitation({
              article: articleRef.current,
              blockId: activeCitationBlockId,
              bodyFrame: bodyFrameRef.current,
            });
          }}
          ref={bodyFrameRef}
          referrerPolicy="no-referrer"
          sandbox="allow-same-origin"
          // safe-html: sanitizeDom in apps/api/src/lib/files/email-to-html.ts strips active content and sets a CSP; localizeEmailBodyHtml adds only escaped labels, and the sandbox omits allow-scripts.
          srcDoc={bodyHtml}
          style={{ height: 0 }}
          title={t("emailViewer.bodyTitle")}
        />
      </div>
    </article>
  );
};

const EmailParticipantRow = ({
  activeCitationBlockId,
  citationBlockId,
  label,
  values,
}: {
  activeCitationBlockId: string | null;
  citationBlockId: EmailHeaderCitationId;
  label: string;
  values: readonly string[];
}) => {
  if (values.length === 0) {
    return null;
  }
  const valueOccurrences = new Map<string, number>();

  return (
    <DetailsItem data-stella-email-anchor={citationBlockId} label={label}>
      <span
        className={cn(
          "text-start wrap-break-word",
          activeCitationBlockId === citationBlockId && ACTIVE_CITATION_CLASS,
        )}
      >
        {values.map((value, index) => (
          <Fragment key={getOccurrenceKey(value, valueOccurrences)}>
            {index > 0 ? ", " : null}
            <BidiText>{value}</BidiText>
          </Fragment>
        ))}
      </span>
    </DetailsItem>
  );
};

const scrollToEmailCitation = ({
  article,
  blockId,
  bodyFrame,
}: {
  article: HTMLElement | null;
  blockId: string;
  bodyFrame: HTMLIFrameElement | null;
}): void => {
  const bodyDocument = bodyFrame?.contentDocument;
  if (bodyDocument) {
    for (const active of bodyDocument.querySelectorAll<HTMLElement>(
      "[data-stella-email-citation-active]",
    )) {
      delete active.dataset["stellaEmailCitationActive"];
    }
  }

  const headerTarget = findEmailCitationElement(article, blockId);
  if (headerTarget) {
    revealEnclosingDisclosures(headerTarget);
    headerTarget.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }

  if (!bodyDocument) {
    return;
  }
  const bodyTarget = findEmailCitationElement(bodyDocument.body, blockId);
  if (!bodyTarget) {
    return;
  }
  revealEnclosingDisclosures(bodyTarget);
  bodyTarget.dataset["stellaEmailCitationActive"] = "";
  resizeEmailBodyFrame(bodyFrame);
  const articleRect = article?.getBoundingClientRect();
  const frameRect = bodyFrame.getBoundingClientRect();
  const targetRect = bodyTarget.getBoundingClientRect();
  if (!article || !articleRect) {
    return;
  }
  const targetTop =
    article.scrollTop +
    frameRect.top -
    articleRect.top +
    targetRect.top -
    article.clientHeight / 2 +
    targetRect.height / 2;
  article.scrollTo({
    behavior: "smooth",
    top: Math.max(0, targetTop),
  });
};

const resizeEmailBodyFrame = (frame: HTMLIFrameElement | null): void => {
  const bodyDocument = frame?.contentDocument;
  const body = bodyDocument?.body;
  const documentElement = bodyDocument?.documentElement;
  if (!frame || !bodyDocument || !body || !documentElement) {
    return;
  }
  // Collapse the viewport before measuring so viewport-sized metrics cannot
  // preserve the previous height after quoted history or a signature closes.
  frame.style.height = "0px";
  const bodyStyle = bodyDocument.defaultView?.getComputedStyle(body);
  const marginBlockStart =
    Number.parseFloat(bodyStyle?.marginBlockStart ?? "0") || 0;
  const marginBlockEnd =
    Number.parseFloat(bodyStyle?.marginBlockEnd ?? "0") || 0;
  frame.style.height = `${getEmailBodyFrameHeight({
    body: {
      clientHeight: body.clientHeight,
      offsetHeight: body.offsetHeight,
      renderedHeight: body.getBoundingClientRect().height,
      scrollHeight: body.scrollHeight,
      scrollWidth: body.scrollWidth,
    },
    documentElement: {
      clientHeight: documentElement.clientHeight,
      offsetHeight: documentElement.offsetHeight,
      scrollHeight: documentElement.scrollHeight,
      scrollWidth: documentElement.scrollWidth,
    },
    marginBlockEnd,
    marginBlockStart,
  })}px`;
};

const findEmailCitationElement = (
  root: ParentNode | null,
  blockId: string,
): HTMLElement | null => {
  if (!root) {
    return null;
  }
  for (const element of root.querySelectorAll<HTMLElement>(
    "[data-stella-email-anchor]",
  )) {
    if (element.dataset["stellaEmailAnchor"] === blockId) {
      return element;
    }
  }
  return null;
};

const getOccurrenceKey = (
  value: string,
  occurrences: Map<string, number>,
): string => {
  const occurrence = occurrences.get(value) ?? 0;
  occurrences.set(value, occurrence + 1);
  return `${value}:${occurrence}`;
};
