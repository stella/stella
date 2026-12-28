import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { TableHead } from "@stll/ui/table";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { ReviewDelta } from "@/components/ai-suggestions/review-delta";
import { REVIEW_SECTION_LABEL_CLASS } from "@/components/ai-suggestions/review-passage-side";

/** A dash, not a word: the cell is hidden from assistive technology, and the
 *  column heading already says which document the empty value belongs to. */
const MISSING_VALUE_GLYPH = "—";

const CELL_CLASS = "text-sm leading-6";

export type ParameterDelta = Extract<ReviewDelta, { kind: "parameter" }>;

type TermValueProps = {
  value: ParameterDelta["target"];
  onShowInDocument?: ((blockId: string) => void) | undefined;
};

const TermValue = ({ value, onShowInDocument }: TermValueProps) => {
  const t = useTranslations();
  if (value === null) {
    return <span aria-hidden="true">{MISSING_VALUE_GLYPH}</span>;
  }
  if (onShowInDocument === undefined) {
    return <BidiText as="span">{value.text}</BidiText>;
  }
  return (
    <Button
      aria-label={t("inspector.review.showInDocument")}
      onClick={() => onShowInDocument(value.citation.blockId)}
      variant="plain"
    >
      <BidiText
        as="span"
        className="hover:text-foreground decoration-foreground-placeholder text-start underline underline-offset-2"
      >
        {value.text}
      </BidiText>
    </Button>
  );
};

export type ReviewTermTableProps = {
  targetLabel: string;
  standardLabel: string;
  delta: ParameterDelta;
  onShowInDocument?: ((blockId: string) => void) | undefined;
};

export const ReviewTermTable = ({
  targetLabel,
  standardLabel,
  delta,
  onShowInDocument,
}: ReviewTermTableProps) => (
  <ul className="space-y-1">
    <TermSide label={targetLabel}>
      <span className={cn(CELL_CLASS, "text-foreground min-w-0 tabular-nums")}>
        <TermValue onShowInDocument={onShowInDocument} value={delta.target} />
      </span>
    </TermSide>
    <TermSide label={standardLabel}>
      <span
        className={cn(CELL_CLASS, "text-muted-foreground min-w-0 tabular-nums")}
      >
        <TermValue value={delta.standard} />
      </span>
    </TermSide>
  </ul>
);

const TermSide = ({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) => (
  <li className="min-w-0">
    <TruncatedText
      className="text-muted-foreground text-xs"
      render={<BidiText as="div" />}
    >
      {label}
    </TruncatedText>
    {children}
  </li>
);

/** A column heading that names a document: truncated to its column, with the
 *  full name in a tooltip when it is cut off, so a long reference name stays
 *  readable. */
export const ColumnHeader = ({ label }: { label: string }) => (
  <TableHead align="end" scope="col">
    <span className={cn(REVIEW_SECTION_LABEL_CLASS, "block")}>
      <TruncatedText>
        <BidiText as="span">{label}</BidiText>
      </TruncatedText>
    </span>
  </TableHead>
);
