import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { formatFileSize } from "@stll/ui/file-size";
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { ReviewDiffText } from "@stll/ui/review-diff-text";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useShowMoreLabel } from "@/components/capped-items";
import { ChangedToArrow } from "@/components/changed-to-arrow";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SkillFileChangeBadge } from "@/components/skill-publishing/skill-change-row";
import { useFormatter } from "@/i18n/formatting-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { ChangedLinesCount } from "./changed-lines-count";
import type { ComparedLine } from "./compare-file.logic";
import {
  fileComparisonOptions,
  type FileTextSource,
} from "./file-comparison-query";
import {
  columnSegments,
  type FileSide,
  REVEALED_LINES,
  type RevealedLines,
  type ReviewedFile,
  type ReviewItem,
} from "./skill-changes.logic";

export type ReviewColumns = "one" | "two";

/** What a reviewer can do with a row. */
export type ReviewRowActions = {
  onOpenSide?:
    ((file: ReviewedFile, side: "after" | "before") => void) | undefined;
  onReveal: (foldId: string, lines: RevealedLines) => void;
  onToggleOpen: (file: ReviewedFile, open: boolean) => void;
  /** Absent where a review keeps no ticks. */
  onViewed?: ((file: ReviewedFile, viewed: boolean) => void) | undefined;
};

type ReviewRowProps = {
  actions: ReviewRowActions;
  columns: ReviewColumns;
  /** The row the reader was brought to. */
  current: boolean;
  item: ReviewItem;
  source: FileTextSource;
  viewed: boolean;
};

/** One row of a review. */
export const ReviewRow = ({
  actions,
  columns,
  current,
  item,
  source,
  viewed,
}: ReviewRowProps) => {
  const t = useTranslations();
  switch (item.type) {
    case "header":
      return (
        <FileHeader
          actions={actions}
          current={current}
          file={item.file}
          open={item.open}
          viewed={viewed}
        />
      );
    case "line":
      return columns === "one" ? (
        <OneColumnLine current={current} line={item.line} />
      ) : (
        <TwoColumnLine current={current} line={item.line} />
      );
    case "fold":
      return <Fold item={item} onReveal={actions.onReveal} />;
    case "pending":
      return <PendingFile file={item.file} source={source} />;
    case "closed":
      return (
        <Note>
          {t("knowledge.agentSkills.review.largeFile")}
          <Button
            onClick={() => actions.onToggleOpen(item.file, true)}
            size="xs"
            variant="outline"
          >
            {t("knowledge.agentSkills.review.showChanges")}
          </Button>
        </Note>
      );
    case "moved":
      return <Note>{t("knowledge.agentSkills.review.onlyMoved")}</Note>;
    case "replaced":
      return <Note>{t("knowledge.agentSkills.review.tooDifferent")}</Note>;
    case "other":
      return <OtherFile item={item} onOpenSide={actions.onOpenSide} />;
    case "end":
      return <div className="h-4" />;
    default:
      item satisfies never;
      return panic("Unhandled review row");
  }
};

type FileHeaderProps = {
  actions: ReviewRowActions;
  current: boolean;
  file: ReviewedFile;
  open: boolean;
  viewed: boolean;
};

const FileHeader = ({
  actions: { onToggleOpen, onViewed },
  current,
  file,
  open,
  viewed,
}: FileHeaderProps) => {
  const t = useTranslations();
  const { change, content, path, previousPath } = file;
  return (
    // The tint lets the lines it covers through, so it lies on the page color.
    <div className="bg-background" data-slot="reviewed-file-header">
      <div
        className={cn(
          "bg-muted flex h-10 items-center gap-2 border-y px-2",
          current && "border-foreground-disabled",
        )}
      >
        <h3 className="flex min-w-0 flex-1">
          <Button
            aria-expanded={open}
            className="flex w-full min-w-0 items-center"
            onClick={() => onToggleOpen(file, !open)}
            variant="plain"
          >
            <DirectionalIcon
              className={cn("me-2 size-4 shrink-0", open && "rotate-90")}
              flip={!open}
              icon={ChevronRightIcon}
            />
            <TruncatedText className="min-w-0 text-sm font-medium">
              {previousPath !== null && (
                <>
                  <BidiText>{previousPath}</BidiText>
                  <ChangedToArrow />
                </>
              )}
              <BidiText>{path}</BidiText>
            </TruncatedText>
          </Button>
        </h3>
        {content.type === "text" && content.changedLines !== null && (
          <ChangedLinesCount {...content.changedLines} />
        )}
        <SkillFileChangeBadge change={change} />
        {onViewed !== undefined && (
          <Label className="shrink-0 text-xs font-normal">
            <Checkbox
              checked={viewed}
              onCheckedChange={(next) => onViewed(file, next)}
            />
            {t("knowledge.agentSkills.review.viewed")}
          </Label>
        )}
      </div>
    </div>
  );
};

type LineProps = { current: boolean; line: ComparedLine };

const LINE_TEXT_CLASS =
  "min-h-5 min-w-0 px-3 leading-5 wrap-anywhere whitespace-pre-wrap";

const LineNumber = ({ value }: { value: number | null }) => (
  <span
    aria-hidden="true"
    className="text-muted-foreground w-10 shrink-0 pe-2 text-end text-xs leading-5 tabular-nums select-none"
  >
    {value}
  </span>
);

const OneColumnLine = ({ current, line }: LineProps) => (
  <div
    className={cn(
      "flex border-s-2 py-px text-sm",
      line.change !== "none" ? "border-foreground/30" : "border-transparent",
      current && "bg-accent",
    )}
  >
    <span className="hidden sm:contents">
      <LineNumber value={line.oldNumber} />
    </span>
    <LineNumber value={line.newNumber} />
    <p className={cn(LINE_TEXT_CLASS, "flex-1")} dir="auto">
      <ReviewDiffText segments={line.segments} />
    </p>
  </div>
);

const TwoColumnLine = ({ current, line }: LineProps) => (
  <div
    className={cn(
      "grid grid-cols-2 divide-x border-s-2 text-sm",
      line.change !== "none" ? "border-foreground/30" : "border-transparent",
      current && "bg-accent",
    )}
  >
    <LineColumn line={line} number={line.oldNumber} side="before" />
    <LineColumn line={line} number={line.newNumber} side="after" />
  </div>
);

type LineColumnProps = {
  line: ComparedLine;
  number: number | null;
  side: "after" | "before";
};

const LineColumn = ({ line, number, side }: LineColumnProps) =>
  number === null ? (
    <div className="bg-muted/50" />
  ) : (
    <div className="flex min-w-0 py-px">
      <LineNumber value={number} />
      <p className={cn(LINE_TEXT_CLASS, "flex-1")} dir="auto">
        <ReviewDiffText segments={columnSegments(line, side)} />
      </p>
    </div>
  );

type FoldProps = {
  item: Extract<ReviewItem, { type: "fold" }>;
  onReveal: ReviewRowActions["onReveal"];
};

/** Unchanged lines, brought back from the end next to what is on screen. */
const Fold = ({ item: { foldId, hidden, reveals }, onReveal }: FoldProps) => {
  const t = useTranslations();
  const showMore = useShowMoreLabel();
  const step = Math.min(hidden, REVEALED_LINES);
  if (hidden <= REVEALED_LINES || !(reveals.top || reveals.bottom)) {
    return (
      <FoldFrame>
        <Button
          onClick={() => onReveal(foldId, { bottom: 0, top: hidden })}
          size="xs"
          variant="ghost"
        >
          {showMore(hidden)}
        </Button>
      </FoldFrame>
    );
  }
  return (
    <FoldFrame>
      {reveals.top && (
        <Button
          onClick={() => onReveal(foldId, { bottom: 0, top: step })}
          size="xs"
          variant="ghost"
        >
          <ArrowDownIcon />
          {showMore(step)}
        </Button>
      )}
      {reveals.bottom && (
        <Button
          onClick={() => onReveal(foldId, { bottom: step, top: 0 })}
          size="xs"
          variant="ghost"
        >
          <ArrowUpIcon />
          {showMore(step)}
        </Button>
      )}
      <span className="text-muted-foreground text-xs">
        {t("knowledge.agentSkills.review.unchangedLines", { count: hidden })}
      </span>
    </FoldFrame>
  );
};

const FoldFrame = ({ children }: { children: ReactNode }) => (
  <div className="bg-muted/40 flex min-h-8 flex-wrap items-center gap-2 px-2">
    {children}
  </div>
);

const Note = ({ children }: { children: ReactNode }) => (
  <div className="text-muted-foreground flex min-h-10 flex-wrap items-center gap-2 px-4 py-2 text-sm">
    {children}
  </div>
);

type PendingFileProps = { file: ReviewedFile; source: FileTextSource };

/** A file whose texts are read because the reviewer got to it. */
const PendingFile = ({ file, source }: PendingFileProps) => {
  const view = queryView(useQuery(fileComparisonOptions(source, file)));
  useQueryViewError(view, "ReviewedFile:query");
  return (
    <div className="min-h-32 px-4 py-3">
      <QueryViewFeedback view={view} />
    </div>
  );
};

type OtherFileProps = {
  item: Extract<ReviewItem, { type: "other" }>;
  onOpenSide: ReviewRowActions["onOpenSide"];
};

/** A file that is not text: what each version weighs, and the way to it. */
const OtherFile = ({
  item: { after, before, file },
  onOpenSide,
}: OtherFileProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const size = (side: FileSide) => formatFileSize(side.sizeBytes, format);
  return (
    <Note>
      <span className="tabular-nums">
        {before !== null && size(before)}
        {before !== null && after !== null && <ChangedToArrow />}
        {after !== null && size(after)}
      </span>
      {onOpenSide !== undefined && before !== null && (
        <Button
          onClick={() => onOpenSide(file, "before")}
          size="xs"
          variant="outline"
        >
          {t("knowledge.agentSkills.review.openPublished")}
        </Button>
      )}
      {onOpenSide !== undefined && after !== null && (
        <Button
          onClick={() => onOpenSide(file, "after")}
          size="xs"
          variant="outline"
        >
          {t("knowledge.agentSkills.review.openNew")}
        </Button>
      )}
    </Note>
  );
};
