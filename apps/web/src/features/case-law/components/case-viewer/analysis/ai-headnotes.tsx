import { Fragment } from "react";

import { useTranslations } from "use-intl";

import type { AiHeadnotePlacement } from "@stll/decision-reader/decision-text";
import {
  HeadnoteBlock,
  HeadnoteLead,
} from "@stll/decision-reader/headnote-block";
import type { HeadnoteOrigin } from "@stll/decision-reader/headnote-origin.logic";
import { LeadText } from "@stll/decision-reader/lead-text";
import type {
  AnalysisCitedSpan,
  DecisionAnalysis,
} from "@stll/legal-ast/analysis";
import { analysisLayersOf } from "@stll/legal-ast/analysis";
import type { Block } from "@stll/legal-ast/document-ast";
import { BidiText } from "@stll/ui/bidi-text";

import { CitationChip } from "@/components/references/citation-chip";
import { useFormatter } from "@/i18n/formatting-context";

import { useUnresolvedCitationTelemetry } from "../paragraph-citation-telemetry";
import { resolveParagraphReference } from "../paragraph-reference.logic";

/** Everything here was written by a model, and each part says so. */
const AI_ORIGIN = { type: "ai" } as const satisfies HeadnoteOrigin;

type AiHeadnotesProps = {
  analysis: DecisionAnalysis;
  blocks: Block[];
  /** The decision's language, for the cited text a reference previews. */
  language: string;
  /** Scrolls the text to a paragraph a claim rests on. */
  onAnchorClick: (startAnchorId: string, endAnchorId: string) => void;
  /** Whether the model's sentence opens the decision or the court's does. */
  placement: AiHeadnotePlacement;
};

/**
 * Whether an analysis carries any of these layers. A stored analysis from
 * before they existed carries none, and then the reader is given nothing to
 * draw: an absent layer is absent, never an empty row above the text.
 */
export const hasAiHeadnotes = (analysis: DecisionAnalysis): boolean => {
  const { abstract, holding, topics } = analysisLayersOf(analysis);
  return holding !== null || abstract !== null || topics.length > 0;
};

/**
 * What a model wrote about the decision as a whole. Its sentence opens the
 * decision where the court published none; the abstract and the topics fold
 * into one row beneath, and the sentence joins them where the court's own
 * leads.
 */
export const AiHeadnotes = ({
  analysis,
  blocks,
  language,
  onAnchorClick,
  placement,
}: AiHeadnotesProps) => {
  const t = useTranslations();
  const { abstract, holding, topics } = analysisLayersOf(analysis);
  useUnresolvedCitationTelemetry({
    blocksForAnchor: () => blocks,
    ranges: [holding, abstract]
      .flatMap((layer) => (layer === null ? [] : layer.spans))
      .flatMap(({ anchors }) => anchors),
    source: analysis.inputFingerprint,
  });

  const passageOf = (layer: NonNullable<typeof holding>) => (
    <BidiText as="span" lang={layer.language}>
      <CitedSpans
        blocks={blocks}
        language={language}
        onAnchorClick={onAnchorClick}
        spans={layer.spans}
      />
    </BidiText>
  );
  const foldedSentence = placement === "folded" ? holding : null;

  return (
    <>
      {placement === "lead" && holding !== null && (
        <HeadnoteLead
          characters={characterCount(holding.spans)}
          content="beside-decision"
          label={t("caseLaw.viewer.legalSentence")}
          origin={AI_ORIGIN}
        >
          <p className="reader-prose">{passageOf(holding)}</p>
        </HeadnoteLead>
      )}

      {(foldedSentence !== null || abstract !== null || topics.length > 0) && (
        <HeadnoteBlock
          content="beside-decision"
          defaultOpen={false}
          label={
            foldedSentence === null
              ? t(
                  topics.length === 0
                    ? "caseLaw.viewer.abstract"
                    : "caseLaw.viewer.abstractAndTopics",
                )
              : t(
                  topics.length === 0
                    ? "caseLaw.viewer.legalSentenceAndAbstract"
                    : "caseLaw.viewer.legalSentenceAbstractAndTopics",
                )
          }
          origin={AI_ORIGIN}
        >
          <div className="space-y-3">
            {foldedSentence !== null && (
              <p className="reader-prose">{passageOf(foldedSentence)}</p>
            )}
            {abstract !== null && (
              <p className="reader-prose text-foreground-strong-muted">
                {passageOf(abstract)}
              </p>
            )}
            {topics.length > 0 && (
              <p
                className="reader-chrome text-muted-foreground text-xs"
                data-slot="ai-topics"
              >
                <BidiText>{topics.join(" · ")}</BidiText>
              </p>
            )}
          </div>
        </HeadnoteBlock>
      )}
    </>
  );
};

type CitedSpansProps = {
  blocks: Block[];
  language: string;
  onAnchorClick: (startAnchorId: string, endAnchorId: string) => void;
  spans: readonly AnalysisCitedSpan[];
};

/**
 * A passage with each claim's citations drawn where the claim ends: after
 * the span's last word, before the space that follows it, so a citation
 * never lands at the start of the next claim.
 */
function CitedSpans({
  blocks,
  language,
  onAnchorClick,
  spans,
}: CitedSpansProps) {
  const format = useFormatter();
  return spanOffsets(spans).map(({ span, start }) => {
    const claim = span.text.trimEnd();
    return (
      <Fragment key={start}>
        <LeadText text={claim} />
        {span.anchors
          .map((range) =>
            resolveParagraphReference({
              blocks,
              formatNumber: format.number,
              range,
            }),
          )
          .filter((anchor) => anchor !== null)
          // Both endpoints, so equal ranges sit side by side for the
          // dedupe below however the span listed them.
          .toSorted(
            (left, right) =>
              left.startIndex - right.startIndex ||
              left.endIndex - right.endIndex,
          )
          .filter(
            (anchor, index, anchors) =>
              index === 0 ||
              anchor.startAnchorId !== anchors[index - 1]?.startAnchorId ||
              anchor.endAnchorId !== anchors[index - 1]?.endAnchorId,
          )
          .map((anchor) => (
            <Fragment key={`${anchor.startAnchorId}-${anchor.endAnchorId}`}>
              {" "}
              <CitationChip
                kind="paragraph"
                language={language}
                onAnchorClick={onAnchorClick}
                reference={anchor}
              />
            </Fragment>
          ))}
        {span.text.slice(claim.length)}
      </Fragment>
    );
  });
}

/** The passage's length, without the citations drawn into it. */
const characterCount = (spans: readonly AnalysisCitedSpan[]): number =>
  spans.reduce((total, { text }) => total + text.length, 0);

/** Each span with its offset in the passage: a stable key for a fixed text. */
function spanOffsets(
  spans: readonly AnalysisCitedSpan[],
): { span: AnalysisCitedSpan; start: number }[] {
  let start = 0;
  return spans.map((span) => {
    const entry = { span, start };
    start += span.text.length;
    return entry;
  });
}
