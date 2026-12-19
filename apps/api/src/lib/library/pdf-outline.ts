import {
  pdfTypeMode,
  SMALL_TYPE_RATIO,
} from "@stll/case-law-parsers/pdf-bands";
import {
  isDocxHeadingLabel,
  isLegalDivisionHeadingText,
  isLegalProvisionHeadingText,
} from "@stll/docx-legal-ast";
import {
  isHeadingTitleShape,
  labelledHeading,
} from "@stll/legal-ast/case-law-heading";
import type { HeadingLevel } from "@stll/legal-ast/document-ast";
import { OUTLINE_POINT_RE } from "@stll/legal-ast/printed-paragraph-labels";

import { PDF_LEADER_PATTERN, type PreparedBookPage } from "./pdf-page-layout";

const RUNNING_HEADER_PROSE_PATTERN =
  /^(?:[Aa]rticle|[Ss]ection|[Čč]l\.|§)\s*\d+[a-z]?\s+\d+\s+\p{Ll}/u;
const CONTINUED_LINE = /[-\u00ad]$/u;
const MAX_TITLE_LENGTH = 140;
const MIN_BODY_SAMPLES = 4;
const TITLE_SCALE = 1.12;
const TITLE_PITCH = 1.65;
const DIVISION_DESIGNATOR =
  /^\S+\s+(?:\p{Nd}+|[IVXLCDM]+|\p{Lu})(?:[\s.:–-]|$)/u;

const bodyHeightOf = ({ lines, lineBoxes }: PreparedBookPage) => {
  if (!lineBoxes) {
    return undefined;
  }
  // Estimate ordinary type from sustained text, not folios or isolated labels.
  const heights = lineBoxes.flatMap(({ height }, index) =>
    height > 0 && (lines.at(index)?.length ?? 0) >= 24
      ? [Math.round(height * 2) / 2]
      : [],
  );
  return heights.length < MIN_BODY_SAMPLES ? undefined : pdfTypeMode(heights);
};

const isTitleCandidate = (text: string) =>
  text.length > 0 &&
  text.length <= MAX_TITLE_LENGTH &&
  !CONTINUED_LINE.test(text) &&
  !PDF_LEADER_PATTERN.test(text) &&
  isHeadingTitleShape(text) &&
  !RUNNING_HEADER_PROSE_PATTERN.test(text);

const isUnnumberedTitle = (text: string) =>
  !text.endsWith("*") && /^\p{Lu}/u.test(text) && /\p{Ll}/u.test(text);

const inPageBody = (page: PreparedBookPage, y: number) =>
  page.pointHeight === undefined ||
  (y > page.pointHeight * 0.1 && y < page.pointHeight * 0.9);

export const pageHeadingReader = (page: PreparedBookPage) => {
  const bodyHeight = bodyHeightOf(page);
  return (text: string, index: number): HeadingLevel | null => {
    if (!isTitleCandidate(text) || page.noteStarts.has(index)) {
      return null;
    }
    const division =
      isLegalDivisionHeadingText(text) && DIVISION_DESIGNATOR.test(text);
    const provision = isLegalProvisionHeadingText(text);
    const numbered =
      labelledHeading(text) !== null || OUTLINE_POINT_RE.test(text);
    const boxes = page.lineBoxes;
    const box = boxes?.at(index);
    if (box && boxes && bodyHeight !== undefined) {
      if (box.height <= bodyHeight * SMALL_TYPE_RATIO) {
        return null;
      }
      const previous = index > 0 ? boxes.at(index - 1) : undefined;
      const next = boxes.at(index + 1);
      const above = !previous || previous.y - box.y >= bodyHeight * TITLE_PITCH;
      const below = !next || box.y - next.y >= bodyHeight * TITLE_PITCH;
      const prominent = box.height >= bodyHeight * TITLE_SCALE;
      // A numbered first line followed at ordinary pitch by the rest of a
      // paragraph is a list item, even if its first line reads like a title.
      if (
        !prominent &&
        !isDocxHeadingLabel(text) &&
        (!above || (!below && box.width >= next.width * 0.9))
      ) {
        return null;
      }
      if (
        !division &&
        !provision &&
        !numbered &&
        inPageBody(page, box.y) &&
        prominent &&
        above &&
        below &&
        isUnnumberedTitle(text)
      ) {
        return 3;
      }
    }
    if (division) {
      return 1;
    }
    return provision || numbered ? 2 : null;
  };
};
