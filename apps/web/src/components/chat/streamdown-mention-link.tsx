import type React from "react";
import { Fragment, isValidElement } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { panic } from "better-result";
import type { Element } from "hast";
import { useTranslations } from "use-intl";

import {
  type ChatCellCitationTarget,
  type ChatSourceCitationTarget,
  parseCanonicalChatSourceCitationHref,
  parseChatCellCitationHref,
  toChatSourceCitationHref,
} from "@stll/api-contract";
import { isCaseLawDecisionId } from "@stll/api-contract/case-law-decision-route";
import { parseChatMemoryCitationHref } from "@stll/api-contract/chat-memory-citation";
import {
  isReferenceHref,
  referenceFromHref,
} from "@stll/api-contract/chat-reference-href";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { isFolioBlockId } from "@stll/folio-react";
import { MailIcon, TableIcon } from "@stll/ui/icons";
import {
  PreviewCard,
  PreviewCardPopup,
  PreviewCardTrigger,
} from "@stll/ui/preview-card";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { openCellCitation } from "@/components/chat/cell-citation-open";
import {
  ChatDecisionCitation,
  ChatRouteDecisionCitation,
} from "@/components/chat/chat-decision-citation";
import {
  FOLIO_CITATION_MIME_TYPE,
  officeCitationMimeType,
  sourceCitationMimeType,
} from "@/components/chat/citation-file-type.logic";
import {
  openEmailCitationSource,
  openOfficeCitationSource,
  openSourceBoundEntityFile,
} from "@/components/chat/entity-open";
import { useExternalSourceStore } from "@/components/chat/external-source-store";
import { LegalCitationLink } from "@/components/chat/legal-citation-link";
import { MemoryCitationChip } from "@/components/chat/memory-citation-chip";
import type {
  CITATION_ABSORBED_COURT_ATTRIBUTE,
  CITATION_LEAD_IN_ATTRIBUTE,
} from "@/components/chat/rehype-citation-lead-in";
import { activateSourceCitation } from "@/components/chat/source-citation-navigation";
import { CHIP_ICON_CLASS } from "@/components/chip-scale";
import { InlinePill } from "@/components/inline-pill";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { LazyPart } from "@/components/lazy-part";
import {
  ContactReferenceChip,
  contactReferenceId,
  MarkdownReferenceChip,
  ReferenceFileTypeIcon,
} from "@/components/references/reference-chip";
import { env } from "@/env";
import { ProxyChatLink } from "@/features/chat/components/proxy-chat-link";
import { useVerifiedEmailCitationTarget } from "@/hooks/use-verified-email-citation-target";
import { useVerifiedOfficeCitationTarget } from "@/hooks/use-verified-office-citation-target";
import { detached } from "@/lib/detached";
import {
  EMAIL_CITATION_HREF_PREFIX,
  requestEmailCitationScroll,
} from "@/lib/files/email-citations";
import {
  beginOfficeCitationActivation,
  OFFICE_CITATION_HREF_PREFIX,
  requestOfficeCitationNavigation,
} from "@/lib/files/office-citations";
import {
  FOLIO_SCROLL_EVENT,
  type FolioScrollEventDetail,
} from "@/lib/folio-scroll-event";
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

// Hash fragment, NOT a `folio:` scheme. Streamdown runs
// rehype-sanitize over rendered links; only its protocol
// whitelist (http/https/mailto/tel) survives. Custom schemes
// get their href stripped, after which rehype-harden appends
// " [blocked]". Hash-only hrefs are treated as relative and
// pass through untouched, matching how `#stella-entity=`
// and friends already work.
const FOLIO_BLOCK_PREFIX = "#folio:";

const isReactNodeArray = (
  node: React.ReactNode,
): node is readonly React.ReactNode[] => Array.isArray(node);

const getPlainText = (node: React.ReactNode): string | null => {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }

  if (
    isValidElement<{ children?: React.ReactNode }>(node) &&
    node.type === Fragment
  ) {
    return getPlainText(node.props.children);
  }

  if (!isReactNodeArray(node)) {
    return null;
  }

  const parts: string[] = [];
  for (const child of node) {
    if (child === null || child === undefined || typeof child === "boolean") {
      continue;
    }
    const text = getPlainText(child);
    if (text === null) {
      return null;
    }
    parts.push(text);
  }

  return parts.join("");
};

const getHttpUrl = (href: string): URL | null => {
  const safeHref = sanitizeHref(href);
  if (!safeHref) {
    return null;
  }

  try {
    const url = new URL(safeHref);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
};

type StreamdownMentionLinkProps =
  React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    interactive: boolean;
    workspaceId?: string | undefined;
    /** `written`: a web link shows the text it was written with, not a
     *  citation chip (a person's own message, not a model's cited source).
     *  References, mentions and citations render as chips either way. */
    externalLinks?: "citation" | "written" | undefined;
    /** The prose just before the link (`rehypeCitationLeadIn`): an inline
     *  decision citation drops its court badge when this names the court. */
    [CITATION_LEAD_IN_ATTRIBUTE]?: string | undefined;
    /** Trailing bare court abbreviation absorbed by `rehypeCitationLeadIn`. */
    [CITATION_ABSORBED_COURT_ATTRIBUTE]?: string | undefined;
    /** The parsed link, which names its sentence (`citingSentenceOfLink`). */
    node?: Element | undefined;
  };

const ReferenceCitationLink = ({
  href,
  children,
  interactive,
  leadIn,
  absorbedCourt,
  citingLink,
  workspaceId,
}: Omit<
  StreamdownMentionLinkProps,
  | typeof CITATION_LEAD_IN_ATTRIBUTE
  | typeof CITATION_ABSORBED_COURT_ATTRIBUTE
  | "node"
> & {
  href: string;
  leadIn: string | undefined;
  absorbedCourt: string | undefined;
  citingLink: Element | undefined;
}) => {
  const parsed = referenceFromHref(href, getPlainText(children) ?? "", {
    renderWorkspaceId: workspaceId,
  });
  const decision =
    parsed?.type === "reference" && parsed.reference.type === "decision"
      ? parsed.reference
      : null;
  const ref = decision?.locator.type === "ref" ? decision.locator.ref : null;
  const source = useExternalSourceStore((state) =>
    ref === null ? undefined : state.getDecisionSource(ref),
  );
  const fallback = (
    <MarkdownReferenceChip
      href={href}
      interactive={interactive}
      workspaceId={workspaceId}
    >
      {children}
    </MarkdownReferenceChip>
  );
  if (
    decision?.locator.type === "ref" &&
    isCaseLawDecisionId(decision.locator.ref)
  ) {
    return (
      <ChatDecisionCitation
        absorbedCourt={absorbedCourt}
        citingLink={citingLink}
        decisionId={decision.locator.ref}
        leadIn={leadIn}
        passage={children}
        paragraph={decision.paragraph ?? undefined}
        interactive={interactive}
      />
    );
  }
  if (decision?.locator.type === "route") {
    return (
      <ChatRouteDecisionCitation
        absorbedCourt={absorbedCourt}
        citingLink={citingLink}
        leadIn={leadIn}
        params={decision.locator.params}
        passage={children}
        paragraph={decision.paragraph ?? undefined}
        interactive={interactive}
      />
    );
  }
  if (source === undefined) {
    return absorbedCourt !== undefined ? (
      <>
        {absorbedCourt} {fallback}
      </>
    ) : (
      fallback
    );
  }
  return (
    <LegalCitationLink
      absorbedCourt={absorbedCourt}
      citingLink={citingLink}
      appearance="inline"
      anchorId={decision?.paragraph?.anchorId}
      fallback={fallback}
      interactive={interactive}
      leadIn={leadIn}
      linkIconSource={{ kind: "tool-source" }}
      source={source}
      workspaceId={workspaceId}
    >
      {children}
    </LegalCitationLink>
  );
};

export const StreamdownMentionLink = ({
  href,
  children,
  interactive,
  workspaceId,
  externalLinks = "citation",
  // Literal keys: the React Compiler cannot lower computed keys in a
  // destructuring pattern. The props type keys them by the shared constants.
  "data-lead-in": leadIn,
  "data-absorbed-court": absorbedCourt,
  node: citingLink,
  ...props
}: StreamdownMentionLinkProps) => {
  const emailCitation = useVerifiedEmailCitationTarget(href ?? "", workspaceId);
  const withAbsorbedCourt = (node: React.JSX.Element): React.JSX.Element =>
    absorbedCourt !== undefined ? (
      <>
        {absorbedCourt} {node}
      </>
    ) : (
      node
    );
  if (!href) {
    return withAbsorbedCourt(<span {...props}>{children}</span>);
  }

  const sourceCitation = parseCanonicalChatSourceCitationHref(href);
  if (sourceCitation) {
    return withAbsorbedCourt(
      <SourceCitationChip interactive={interactive} target={sourceCitation}>
        {children}
      </SourceCitationChip>,
    );
  }

  const cellCitation = parseChatCellCitationHref(href);
  if (cellCitation) {
    return withAbsorbedCourt(
      <CellCitationChip interactive={interactive} target={cellCitation}>
        {children}
      </CellCitationChip>,
    );
  }

  const memoryId = parseChatMemoryCitationHref(href);
  if (memoryId) {
    return withAbsorbedCourt(
      <MemoryCitationChip interactive={interactive} memoryId={memoryId}>
        {children}
      </MemoryCitationChip>,
    );
  }

  if (href.startsWith(FOLIO_BLOCK_PREFIX)) {
    const rawBlockId = href.slice(FOLIO_BLOCK_PREFIX.length);
    // The AI rendered a `#folio:<id>` href into its answer; refuse
    // anything that doesn't structurally match a folio id so a
    // typo / hallucinated legacy `b-NNNN` doesn't get plumbed
    // through `requestBlockScroll`.
    if (!isFolioBlockId(rawBlockId)) {
      return withAbsorbedCourt(<span {...props}>{children}</span>);
    }
    return withAbsorbedCourt(
      <FolioBlockChip blockId={rawBlockId} interactive={interactive}>
        {children}
      </FolioBlockChip>,
    );
  }

  if (href.startsWith(EMAIL_CITATION_HREF_PREFIX)) {
    if (!emailCitation) {
      return withAbsorbedCourt(<span {...props}>{children}</span>);
    }
    return withAbsorbedCourt(
      <EmailCitationChip
        citation={emailCitation}
        interactive={interactive}
        workspaceId={workspaceId}
      >
        {children}
      </EmailCitationChip>,
    );
  }

  if (href.startsWith(OFFICE_CITATION_HREF_PREFIX)) {
    return withAbsorbedCourt(
      <OfficeCitationLink
        href={href}
        interactive={interactive}
        workspaceId={workspaceId}
      >
        {children}
      </OfficeCitationLink>,
    );
  }

  // Entities, matters, decisions, skills and people: the one reference chip.
  if (isReferenceHref(href)) {
    return (
      <ReferenceCitationLink
        absorbedCourt={absorbedCourt}
        citingLink={citingLink}
        href={href}
        interactive={interactive}
        leadIn={leadIn}
        workspaceId={workspaceId}
      >
        {children}
      </ReferenceCitationLink>
    );
  }

  const contactId = interactive
    ? contactReferenceId(href, new URL(env.VITE_PUBLIC_APP_URL).origin)
    : null;
  if (contactId) {
    return withAbsorbedCourt(
      <ContactReferenceChip contactId={contactId}>
        {children}
      </ContactReferenceChip>,
    );
  }

  const httpUrl =
    getHttpUrl(href) ??
    (href.startsWith("/")
      ? getHttpUrl(new URL(href, env.VITE_PUBLIC_APP_URL).toString())
      : null);
  if (httpUrl && externalLinks === "written") {
    return withAbsorbedCourt(
      <ProxyChatLink
        href={href}
        iconSource={{ kind: "model-text" }}
        urlLabel="written"
      >
        {children}
      </ProxyChatLink>,
    );
  }
  if (httpUrl) {
    return (
      <ExternalCitationLink
        absorbedCourt={absorbedCourt}
        citingLink={citingLink}
        href={href}
        interactive={interactive}
        leadIn={leadIn}
        url={httpUrl}
        workspaceId={workspaceId ?? null}
      >
        {children}
      </ExternalCitationLink>
    );
  }

  // Keep the id: footnote back-links point at the reference anchor.
  return withAbsorbedCourt(
    <ProxyChatLink
      href={href}
      iconSource={{ kind: "model-text" }}
      id={props.id}
    >
      {children}
    </ProxyChatLink>,
  );
};

const loadPassagePreview = async () => {
  const { PdfPassagePreview } = await import("./pdf-passage-preview");
  return { default: PdfPassagePreview };
};

const SourceCitationChip = ({
  children,
  interactive,
  target,
}: {
  children: React.ReactNode;
  interactive: boolean;
  target: ChatSourceCitationTarget;
}) => {
  const tChat = useTranslations("chat");
  const tCommon = useTranslations("common");
  const visibleText = getPlainText(children)?.trim();
  const { fallbackLabel, tooltip } = sourceCitationLabels({
    target,
    tChat,
    tCommon,
  });

  return (
    <InlinePill
      data-block-id={target.type === "docx-folio" ? target.blockId : undefined}
      leadingIcon={
        <ReferenceFileTypeIcon mimeType={sourceCitationMimeType(target)} />
      }
      onActivate={
        interactive
          ? () => {
              detached(
                activateSourceCitation({
                  target,
                  deps: {
                    openSource: async (source, isCurrent) =>
                      await openSourceBoundEntityFile({
                        entityId: source.entityId,
                        entityVersionId: source.entityVersionId,
                        fieldId: source.fieldId,
                        isCurrent,
                        workspaceId: source.workspaceId,
                      }),
                    requestBlockScroll: (request) => {
                      useInspectorCommandStore
                        .getState()
                        .requestBlockScroll(request);
                    },
                    requestPdfPageScroll: (request) => {
                      useInspectorCommandStore
                        .getState()
                        .requestPdfPageScroll(request);
                    },
                    requestPdfPassage: (request) => {
                      useInspectorCommandStore
                        .getState()
                        .requestPdfPassage(request);
                    },
                    dispatchBlockScroll: (detail) => {
                      window.dispatchEvent(
                        new CustomEvent<FolioScrollEventDetail>(
                          FOLIO_SCROLL_EVENT,
                          { detail },
                        ),
                      );
                    },
                  },
                }),
                "streamdown-mention-link.open-source-citation",
              );
            }
          : undefined
      }
      renderPreview={
        interactive && target.type === "pdf-passage"
          ? (trigger) => {
              const quote = (
                <TruncatedText
                  render={<p dir="auto" />}
                  lines={6}
                  hint={false}
                  className="text-start wrap-anywhere"
                >
                  {target.text}
                </TruncatedText>
              );
              return (
                <PreviewCard>
                  <PreviewCardTrigger render={trigger} />
                  <PreviewCardPopup className="w-[min(36rem,calc(100vw-2rem))] flex-col overflow-hidden">
                    <LazyPart
                      key={toChatSourceCitationHref(target)}
                      load={loadPassagePreview}
                      props={{ target, quote }}
                      pending={quote}
                      failure={() => quote}
                    />
                    <div className="text-muted-foreground mt-2 border-t pt-2 text-xs">
                      {tooltip}
                    </div>
                  </PreviewCardPopup>
                </PreviewCard>
              );
            }
          : undefined
      }
      truncate={target.type !== "pdf-passage"}
    >
      {visibleText ? children : fallbackLabel}
    </InlinePill>
  );
};

type SourceCitationLabelsOptions = {
  target: ChatSourceCitationTarget;
  tChat: ReturnType<typeof useTranslations<"chat">>;
  tCommon: ReturnType<typeof useTranslations<"common">>;
};

/**
 * What a source chip says when the answer gave it no text, and what hovering
 * it says it opens. A quoted passage names the passage it opens; the locator
 * kinds name it in their own chip text already.
 */
const sourceCitationLabels = ({
  target,
  tChat,
  tCommon,
}: SourceCitationLabelsOptions): {
  fallbackLabel: string;
  tooltip: string | undefined;
} => {
  switch (target.type) {
    case "docx-folio":
      return { fallbackLabel: target.blockId, tooltip: undefined };
    case "pdf-bates":
      return { fallbackLabel: target.bates, tooltip: undefined };
    case "pdf-passage":
      return {
        fallbackLabel: target.text,
        tooltip: tChat("documentPassageCitation"),
      };
    case "document-version":
      return {
        fallbackLabel: tCommon("document"),
        tooltip: undefined,
      };
    default:
      target satisfies never;
      return panic(`Unhandled source citation: ${String(target)}`);
  }
};

const CellCitationChip = ({
  children,
  interactive,
  target,
}: {
  children: React.ReactNode;
  interactive: boolean;
  target: ChatCellCitationTarget;
}) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const router = useRouter();

  return (
    <InlinePill
      leadingIcon={<TableIcon className={CHIP_ICON_CLASS.text} />}
      onActivate={
        interactive
          ? () => {
              detached(
                openCellCitation({ navigate, queryClient, router, target }),
                "streamdown-mention-link.open-cell-citation",
              );
            }
          : undefined
      }
      truncate
    >
      {children}
    </InlinePill>
  );
};

const EmailCitationChip = ({
  citation,
  children,
  interactive,
  workspaceId,
}: {
  citation: NonNullable<ReturnType<typeof useVerifiedEmailCitationTarget>>;
  children: React.ReactNode;
  interactive: boolean;
  workspaceId: string | undefined;
}) => {
  const router = useRouter();
  const tCommon = useTranslations("common");
  const { target } = citation;
  const retryLabel = tCommon("retry");
  const handleActivate = (): void => {
    if (citation.type === "error") {
      detached(citation.retry(), "email-citation.retry");
      return;
    }
    if (!workspaceId) {
      return;
    }
    if (citation.type === "unverified") {
      detached(
        (async () => {
          const source = await citation.verify();
          if (!source) {
            return;
          }
          openEmailCitationSource({
            documentOnScreen: getCurrentWorkspaceDocument(router.state.matches),
            source,
            workspaceId,
          });
          requestEmailCitationScroll(target);
        })(),
        "email-citation.verify",
      );
      return;
    }
    if (citation.type === "verified") {
      openEmailCitationSource({
        documentOnScreen: getCurrentWorkspaceDocument(router.state.matches),
        source: citation.source,
        workspaceId,
      });
    } else {
      const inspector = useInspectorTabsStore.getState();
      const mountedTab = inspector.tabs.find(
        (tab) =>
          tab.type === "pdf" &&
          tab.id === target.fieldId &&
          tab.entityId === target.entityId,
      );
      if (mountedTab) {
        inspector.setActive(mountedTab.id);
        inspector.setFileFacet(mountedTab.id, "preview");
        inspector.setMinimized(false);
      }
    }
    requestEmailCitationScroll(target);
  };

  return (
    <InlinePill
      {...(citation.type === "error" ? { ariaLabel: retryLabel } : {})}
      {...(citation.type === "error" && interactive
        ? { tooltip: retryLabel }
        : {})}
      data-block-id={target.blockId}
      leadingIcon={<MailIcon className={CHIP_ICON_CLASS.text} />}
      onActivate={
        interactive && (citation.type === "error" || Boolean(workspaceId))
          ? handleActivate
          : undefined
      }
      tone={citation.type === "error" ? "info" : "accent"}
      truncate
    >
      {children}
    </InlinePill>
  );
};

const OfficeCitationChip = ({
  citation,
  children,
  interactive,
  workspaceId,
}: {
  citation: NonNullable<ReturnType<typeof useVerifiedOfficeCitationTarget>>;
  children: React.ReactNode;
  interactive: boolean;
  workspaceId: string | undefined;
}) => {
  const router = useRouter();
  const tChat = useTranslations("chat");
  const tCommon = useTranslations("common");
  const { target } = citation;
  const retryLabel = tCommon("retry");
  const handleActivate = (): void => {
    const isCurrentActivation = beginOfficeCitationActivation();
    if (citation.type === "error") {
      detached(citation.retry(), "office-citation.retry");
      return;
    }
    if (!workspaceId) {
      return;
    }
    detached(
      (async () => {
        const verified = await citation.verify();
        if (!isCurrentActivation()) {
          return;
        }
        if (!verified) {
          stellaToast.add({
            title: tChat("officeCitationUnavailable"),
            type: "info",
          });
          return;
        }
        openOfficeCitationSource({
          documentOnScreen: getCurrentWorkspaceDocument(router.state.matches),
          source: verified.source,
          workspaceId,
        });
        requestOfficeCitationNavigation({
          locator: verified.locator,
          target,
        });
      })(),
      "office-citation.verify",
    );
  };

  return (
    <InlinePill
      {...(citation.type === "error" ? { ariaLabel: retryLabel } : {})}
      {...(citation.type === "error" && interactive
        ? { tooltip: retryLabel }
        : {})}
      data-block-id={target.blockId}
      leadingIcon={
        <ReferenceFileTypeIcon
          mimeType={officeCitationMimeType(target.blockId)}
        />
      }
      onActivate={
        interactive && (citation.type === "error" || Boolean(workspaceId))
          ? handleActivate
          : undefined
      }
      tone={citation.type === "error" ? "info" : "accent"}
      truncate
    >
      {children}
    </InlinePill>
  );
};

const OfficeCitationLink = ({
  children,
  href,
  interactive,
  workspaceId,
}: {
  children: React.ReactNode;
  href: string;
  interactive: boolean;
  workspaceId: string | undefined;
}) => {
  const citation = useVerifiedOfficeCitationTarget(href, workspaceId);
  if (!citation) {
    return <span>{children}</span>;
  }
  return (
    <OfficeCitationChip
      citation={citation}
      interactive={interactive}
      workspaceId={workspaceId}
    >
      {children}
    </OfficeCitationChip>
  );
};

type FolioBlockChipProps = {
  blockId: string;
  interactive: boolean;
  children: React.ReactNode;
};

/**
 * Click-to-scroll chip for an inline `#folio:b-NNNN` citation. The
 * AI emits these in plain answers about an open DOCX. Two delivery
 * paths cover both rendering surfaces:
 *
 *  - **Inspector tab DOCX** — queue a `pendingBlockScroll` in the
 *    inspector store; `PeekDocxViewer` consumes it on its next
 *    effect tick and calls `scrollToBlock` on its editor ref.
 *  - **File-chat-overlay DOCX** — the overlay's editor isn't an
 *    inspector tab, so we ALSO dispatch a window CustomEvent that
 *    any folio editor listens for and reacts to when mounted.
 *
 * Belt-and-braces — whichever surface owns the DOCX picks up the
 * citation; the other ignores it.
 */
const FolioBlockChip = ({
  blockId,
  interactive,
  children,
}: FolioBlockChipProps) => {
  const handleClick = () => {
    const tabsState = useInspectorTabsStore.getState();
    const docxTabId = pickActiveDocxTabId(tabsState);
    if (docxTabId !== null) {
      useInspectorCommandStore
        .getState()
        .requestBlockScroll({ tabId: docxTabId, blockId });
    }
    // Always also broadcast — the overlay editor isn't tracked in
    // the inspector store, so the store path alone is a no-op
    // there.
    window.dispatchEvent(
      new CustomEvent(FOLIO_SCROLL_EVENT, { detail: { blockId } }),
    );
  };

  // Models occasionally emit a degenerate citation where the link
  // text is the bare URL (`[#folio:b-0064](#folio:b-0064)`) or is
  // empty. Surface a clean fallback label so the chip never shows
  // the raw scheme — it's an internal protocol, not user copy.
  const displayedChildren = useFolioChipChildren(children, blockId);

  return (
    <InlinePill
      data-block-id={blockId}
      leadingIcon={
        <ReferenceFileTypeIcon mimeType={FOLIO_CITATION_MIME_TYPE} />
      }
      onActivate={interactive ? handleClick : undefined}
      truncate
    >
      {displayedChildren}
    </InlinePill>
  );
};

const useFolioChipChildren = (
  children: React.ReactNode,
  blockId: string,
): React.ReactNode => {
  const t = useTranslations();
  const text = collectChipText(children).trim();
  if (text.length === 0 || text.toLowerCase().startsWith("#folio:")) {
    // Strip the `seq-` prefix and any leading zeros so the fallback
    // reads as a clean ordinal — e.g. `seq-0064` → `64` → "str. 64".
    // ParaId-shaped ids surface verbatim.
    const numeric = blockId.replace(/^seq-0*/u, "") || blockId;
    return t("chat.folioCitationFallback", { n: numeric });
  }
  return children;
};

const collectChipText = (node: React.ReactNode): string => {
  if (node === null || node === undefined || node === false) {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(collectChipText).join("");
  }
  if (
    isValidElement<{ children?: React.ReactNode }>(node) &&
    node.type === Fragment
  ) {
    return collectChipText(node.props.children);
  }
  return "";
};

const pickActiveDocxTabId = (
  state: ReturnType<typeof useInspectorTabsStore.getState>,
): string | null => {
  const active = state.tabs.find(
    (tab) =>
      tab.id === state.activeId &&
      tab.type === "pdf" &&
      tab.mimeType === DOCX_MIME_TYPE,
  );
  if (active) {
    return active.id;
  }
  // Fall back to the first DOCX tab if the chat tab itself is
  // active. Citations should still work when the user is reading
  // chat alongside the document.
  const fallback = state.tabs.find(
    (tab) => tab.type === "pdf" && tab.mimeType === DOCX_MIME_TYPE,
  );
  return fallback ? fallback.id : null;
};

// A "footnote-style" link label is one whose visible text is short
// and looks like a citation marker — `[1]`, `1`, `(2)`, or the bare
// hostname. Such labels carry no information beyond the chip itself,
// so we render the chip alone. Anything more descriptive (legal
// citations, sentence fragments, human-named sources) is preserved as
// underlined text with the chip appended.
const FOOTNOTE_LABEL_RE = /^[([]?\s*\d{1,3}\s*[)\]]?$/u;
const isFootnoteLabel = (label: string, hostname: string): boolean =>
  FOOTNOTE_LABEL_RE.test(label) || label.toLowerCase() === hostname;

const ExternalCitationLink = ({
  absorbedCourt,
  citingLink,
  children,
  href,
  url,
  workspaceId,
  interactive,
  leadIn,
}: {
  absorbedCourt: string | undefined;
  citingLink: Element | undefined;
  children: React.ReactNode;
  href: string;
  url: URL;
  workspaceId: string | null;
  interactive: boolean;
  leadIn: string | undefined;
}) => {
  const hostname = url.hostname.replace(/^www\./u, "");
  const inlineLabel = (getPlainText(children) ?? "").trim();
  const source = useExternalSourceStore(
    (state) => state.getSource(href) ?? state.getSource(url.toString()),
  );
  const label =
    inlineLabel.length > 0 && !isFootnoteLabel(inlineLabel, hostname)
      ? children
      : (source?.title ?? hostname);
  return (
    <LegalCitationLink
      absorbedCourt={absorbedCourt}
      citingLink={citingLink}
      appearance="inline"
      interactive={interactive}
      leadIn={leadIn}
      externalHref={href}
      // A link the source store does not know came from model text only.
      linkIconSource={
        source === undefined ? { kind: "model-text" } : { kind: "tool-source" }
      }
      source={source ?? { title: inlineLabel || hostname, url: url.toString() }}
      workspaceId={workspaceId}
    >
      {label}
    </LegalCitationLink>
  );
};
