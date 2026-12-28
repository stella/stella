import type {
  ReaderAnswer,
  ReaderAnswerCitation,
} from "@stll/api-contract/reader-answers";
import type { AnnotationAnchorSource } from "@stll/decision-reader/annotation-anchors";
import { readerBlockByAnchor } from "@stll/decision-reader/reader-landing";

import { showReaderBlock } from "@/components/legal-reader/show-reader-block";
import { revealEnclosingDisclosures } from "@/lib/platform/reveal-disclosures";
import { forceReflow } from "@/lib/utils";

import { paragraphRangeIndices } from "./paragraph-reference.logic";
import type { ReaderCitationView } from "./reader-answer-citation.logic";

type JumpToReaderRangeOptions = {
  container: HTMLElement | null;
  citationView: ReaderCitationView;
  anchorId: string;
  endAnchorId: string;
};

export const jumpToReaderRange = ({
  container,
  citationView,
  anchorId,
  endAnchorId,
}: JumpToReaderRangeOptions) => {
  const el = container && readerBlockByAnchor(container, anchorId);
  if (!container || !el) {
    return;
  }
  showReaderBlock(el, container);
  const blocks = citationView.blocksForAnchor(anchorId);
  const range = paragraphRangeIndices(blocks, {
    startAnchorId: anchorId,
    endAnchorId,
  });
  const highlighted =
    range === null ? [] : blocks.slice(range.startIndex, range.endIndex + 1);
  const highlightedElements = highlighted
    .map((block) => readerBlockByAnchor(container, block.anchorId))
    .filter((blockElement) => blockElement !== null);
  if (highlightedElements.length === 0) {
    highlightedElements.push(el);
  }
  for (const blockElement of highlightedElements) {
    delete blockElement.dataset["highlight"];
  }
  forceReflow(el);
  for (const blockElement of highlightedElements) {
    blockElement.dataset["highlight"] = "";
  }
};

const ANSWER_TITLE_LENGTH = 80;

/**
 * What tells an answer apart from another on the same words: the reader's
 * question, else the start of the reply, else none (the quote stands in). An
 * explain answer's user message is the same fixed prompt for every answer,
 * so only its reply tells it apart.
 */
const readerAnswerTitle = ({
  kind,
  messages,
}: ReaderAnswer): string | undefined => {
  const question =
    kind === "ask"
      ? messages.find((message) => message.role === "user")?.content
      : undefined;
  const text =
    question ??
    messages.find(
      (message) => message.role === "assistant" && message.content.length > 0,
    )?.content;
  const title = text?.replaceAll(/\s+/gu, " ").trim();
  if (title === undefined || title.length === 0) {
    return undefined;
  }
  return title.length > ANSWER_TITLE_LENGTH
    ? `${title.slice(0, ANSWER_TITLE_LENGTH - 1).trimEnd()}…`
    : title;
};

export const readerAnswerAnchors = (
  answers: readonly ReaderAnswer[],
  activationLabel: string,
): AnnotationAnchorSource[] =>
  answers.flatMap((answer) =>
    answer.anchor.spans.map((span) => ({
      id: answer.id,
      blockAnchorId: span.paragraphId,
      quote: span.quote,
      startOffset: span.startOffset,
      endOffset: span.endOffset,
      kind: "highlight" as const,
      color: "sky" as const,
      style: "underline" as const,
      activationLabel,
      activationTitle: readerAnswerTitle(answer),
    })),
  );

type OpenReaderAnswerFromMarkOptions = {
  id: string | null;
  answers: readonly ReaderAnswer[];
  onOpen: (answerId: string) => void;
};

export const openReaderAnswerFromMark = ({
  id,
  answers,
  onOpen,
}: OpenReaderAnswerFromMarkOptions): boolean => {
  if (id === null || !answers.some((answer) => answer.id === id)) {
    return false;
  }
  onOpen(id);
  return true;
};

type JumpReaderAnswerCitationOptions = {
  citation: ReaderAnswerCitation;
  decisionId: string;
  root: HTMLElement | null;
  openDecision: (
    decisionId: ReaderAnswerCitation["decisionId"],
    paragraphId: string,
  ) => Promise<void>;
};

export const jumpReaderAnswerCitation = async ({
  citation,
  decisionId,
  root,
  openDecision,
}: JumpReaderAnswerCitationOptions) => {
  if (citation.decisionId !== decisionId) {
    await openDecision(citation.decisionId, citation.paragraphId);
    return;
  }
  if (root === null) {
    return;
  }
  const paragraph = readerBlockByAnchor(root, citation.paragraphId);
  if (paragraph === null) {
    return;
  }
  revealEnclosingDisclosures(paragraph);
  paragraph.tabIndex = -1;
  paragraph.focus({ preventScroll: true });
  paragraph.scrollIntoView({ behavior: "instant", block: "center" });
};

type AttachReaderAnswerMarkersOptions = {
  root: HTMLElement;
  answers: readonly ReaderAnswer[];
  label: string;
  onOpen: (answerId: string) => void;
};

/** Markers keep answers reachable even when another annotation paints the same words. */
export const attachReaderAnswerMarkers = ({
  root,
  answers,
  label,
  onOpen,
}: AttachReaderAnswerMarkersOptions) => {
  const markers: HTMLButtonElement[] = [];
  for (const answer of answers) {
    const paragraph = readerBlockByAnchor(
      root,
      answer.anchor.spans[0].paragraphId,
    );
    if (paragraph === null) {
      continue;
    }
    const marker = root.ownerDocument.createElement("button");
    marker.type = "button";
    marker.textContent = "¶";
    marker.className = "reader-chrome text-muted-foreground px-1 text-xs";
    marker.dataset["readerChrome"] = "";
    marker.dataset["readerAnswerMarker"] = answer.id;
    marker.setAttribute("aria-label", label);
    marker.addEventListener("click", () => onOpen(answer.id));
    paragraph.append(marker);
    markers.push(marker);
  }
  return () => {
    for (const marker of markers) {
      marker.remove();
    }
  };
};
