"use client";

import type { ReactNode } from "react";

import { DottedDetail } from "./dotted-detail";

type AiLabelProps = {
  /**
   * The words on the page ("written by AI", "AI topics"), already translated.
   * They are also the control's accessible name, so what a sighted reader
   * sees is what a screen-reader user hears.
   */
  label: ReactNode;
  /** The card's bold line, already translated. */
  title: string;
  /**
   * What the reader is told about the content the mark stands beside, already
   * translated. Hosts pass the sentence for one closed disclosure context
   * (`@stll/api-contract/ai-disclosure`), never free text.
   */
  disclosure: string;
};

/**
 * The mark on content a model wrote: plain words in the type of the line they
 * stand in, whose card says what that means. Never inside another control (a
 * `<summary>`, a link, a button): it is a button itself.
 */
export const AiLabel = ({ label, title, disclosure }: AiLabelProps) => (
  <DottedDetail data-slot="ai-label" detail={disclosure} title={title}>
    {label}
  </DottedDetail>
);
