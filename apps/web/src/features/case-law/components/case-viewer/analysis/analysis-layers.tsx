import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { ReaderAiLabel } from "@stll/decision-reader/reader-ai-label";
import type { DecisionAnalysis } from "@stll/legal-ast/analysis";
import {
  analysisLayersOf,
  significanceStatementOf,
} from "@stll/legal-ast/analysis";
import { BidiText } from "@stll/ui/bidi-text";

type AnalysisLayersProps = {
  analysis: DecisionAnalysis;
  /**
   * The decision's citation summary shows a later citing decision. Until it
   * does, no later-treatment note is drawn, whatever the stored analysis
   * says: a note written before `none` existed may describe an empty graph.
   */
  citedLater: boolean;
};

/**
 * One layer, under its own name and its own AI mark. The mark is repeated
 * per layer rather than left to the column's badge: a reader who lands on
 * the abstract must be told that sentence was written by a model, without
 * having to scroll to find out.
 *
 * Generated text is never the decision's: as reader chrome it carries no
 * anchored words, so no selection over it reaches Ask AI or Explain.
 */
const Layer = ({
  children,
  label,
}: {
  children: ReactNode;
  /** The layer's own name, already translated by the caller. */
  label: string;
}) => {
  const t = useTranslations();
  return (
    <section className="px-2 pt-4" data-reader-chrome="">
      <h3 className="text-muted-foreground pb-1 text-xs font-medium">
        <ReaderAiLabel
          context="caseLaw"
          label={t("caseLaw.analysis.aiLayer", { layer: label })}
        />
      </h3>
      {children}
    </section>
  );
};

/**
 * The written layer that keeps the margin column: how later courts have
 * treated the decision, when the corpus has been read for it. The holding,
 * the abstract and the topics open the decision itself (`AiHeadnotes`).
 *
 * A stored analysis from before this layer existed carries none, and then
 * nothing renders: an absent layer is absent, never an empty box.
 */
export const AnalysisLayers = ({
  analysis,
  citedLater,
}: AnalysisLayersProps) => {
  const t = useTranslations();
  // `none`: no later decision cites this one, so the section is not drawn.
  const significance = citedLater
    ? significanceStatementOf(analysisLayersOf(analysis).significance)
    : null;

  if (significance === null) {
    return null;
  }

  return (
    <div className="border-border-subtle border-b pb-3">
      <Layer label={t("caseLaw.analysis.treatment")}>
        <BidiText
          className="text-muted-foreground text-xs leading-relaxed"
          lang={significance.language}
        >
          {significance.text}
        </BidiText>
      </Layer>
    </div>
  );
};
