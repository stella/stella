import { type ReactNode, useRef, useState } from "react";

import { useHotkey } from "@tanstack/react-hotkeys";
import { useQueries } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useElementSize } from "@stll/ui/effects-dom";
import {
  AlignJustifyIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  Columns2Icon,
  FolderTreeIcon,
} from "@stll/ui/icons";
import { SegmentedIconToggle } from "@stll/ui/segmented-icon-toggle";
import {
  Sheet,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";

import Tooltip from "@/components/tooltip";
import { queryView } from "@/lib/query-view.logic";
import { useEffectiveHotkey } from "@/lib/use-effective-shortcuts";

import { ChangedFilesTree } from "./changed-files-tree";
import { ChangedLinesCount } from "./changed-lines-count";
import {
  fileComparisonOptions,
  type FileTextSource,
} from "./file-comparison-query";
import type { ReviewColumns, ReviewRowActions } from "./review-rows";
import {
  changeStops,
  isLargeFile,
  type RevealedLines,
  type ReviewedFile,
  reviewItems,
  totalChangedLines,
} from "./skill-changes.logic";
import { ReviewRows, type ReviewRowsHandle } from "./virtual-review-rows";

/** Which files a person has been through, kept by whoever shows the review. */
export type ViewedFiles = {
  isViewed: (file: ReviewedFile) => boolean;
  onViewed: (file: ReviewedFile, viewed: boolean) => void;
};

type SkillChangesReviewProps = {
  /** Stands above the files and scrolls with them. */
  children?: ReactNode;
  columns: ReviewColumns;
  files: readonly ReviewedFile[];
  onColumns: (columns: ReviewColumns) => void;
  onOpenSide?: ReviewRowActions["onOpenSide"];
  source: FileTextSource;
  viewedFiles?: ViewedFiles | undefined;
};

/** Below this width two columns would leave a few words on a line. */
const MIN_TWO_COLUMN_WIDTH_PX = 760;

/**
 * Changed files one below another, beside their folder tree. Texts are read
 * and compared when a file comes on screen, and only the rows in view are
 * drawn, so the size of a change does not decide how fast it opens.
 */
export const SkillChangesReview = ({
  children,
  columns,
  files,
  onColumns,
  onOpenSide,
  source,
  viewedFiles,
}: SkillChangesReviewProps) => {
  const [opened, setOpened] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [revealed, setRevealed] = useState<ReadonlyMap<string, RevealedLines>>(
    new Map(),
  );
  // The file on screen reads itself; this only follows what was read.
  const comparisons = useQueries({
    queries: files.map((file) => ({
      ...fileComparisonOptions(source, file),
      enabled: false,
    })),
    combine: (results) =>
      results.map((result) => queryView(result, { isEmpty: () => false })),
  });
  const compared = new Map(
    files.flatMap(({ key }, index) => {
      const view = comparisons[index];
      return view?.type === "items" ? [[key, view.items] as const] : [];
    }),
  );
  const isViewed = (file: ReviewedFile) => viewedFiles?.isViewed(file) ?? false;
  // A choice to open or close holds for the version it was made about.
  const choiceKey = ({ key, version }: ReviewedFile) => `${key}:${version}`;
  const items = reviewItems({
    compared,
    files,
    isOpen: (file) =>
      opened.get(choiceKey(file)) ?? !(isViewed(file) || isLargeFile(file)),
    revealed,
  });
  const chooseOpen = (file: ReviewedFile, open: boolean | null) =>
    setOpened((previous) => {
      const next = new Map(previous);
      if (open === null) {
        next.delete(choiceKey(file));
      } else {
        next.set(choiceKey(file), open);
      }
      return next;
    });
  const isMobile = useIsMobile();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const rows = useRef<ReviewRowsHandle>(null);
  const width = useElementSize(container)?.width ?? 0;
  const fitsTwoColumns = width >= MIN_TWO_COLUMN_WIDTH_PX;
  const shownColumns = fitsTwoColumns ? columns : "one";
  const goTo = (direction: "next" | "previous") =>
    rows.current?.goTo(direction);
  useHotkey(useEffectiveHotkey("nextSuggestion"), () => goTo("next"));
  useHotkey(useEffectiveHotkey("previousSuggestion"), () => goTo("previous"));

  const actions: ReviewRowActions = {
    onOpenSide,
    onReveal: (foldId, lines) =>
      setRevealed((previous) => {
        const shown = previous.get(foldId) ?? { bottom: 0, top: 0 };
        return new Map(previous).set(foldId, {
          bottom: shown.bottom + lines.bottom,
          top: shown.top + lines.top,
        });
      }),
    onToggleOpen: (file, open) => {
      rows.current?.keepHeader(file);
      chooseOpen(file, open);
    },
    onViewed:
      viewedFiles === undefined
        ? undefined
        : (file, viewed) => {
            rows.current?.keepHeader(file);
            viewedFiles.onViewed(file, viewed);
            chooseOpen(file, null);
          },
  };
  const tree = (
    <ChangedFilesTree
      activeKey={activeKey ?? files[0]?.key ?? null}
      files={files}
      isViewed={isViewed}
      onSelect={(key) => {
        setFilesOpen(false);
        rows.current?.goToFile(key);
      }}
    />
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {isMobile ? (
        <FilesSheet onOpenChange={setFilesOpen} open={filesOpen}>
          {tree}
        </FilesSheet>
      ) : (
        <div className="flex w-72 shrink-0 flex-col border-e lg:w-88">
          {tree}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col" ref={setContainer}>
        <ReviewToolbar
          columns={fitsTwoColumns ? shownColumns : null}
          files={files}
          isViewed={viewedFiles === undefined ? undefined : isViewed}
          onColumns={onColumns}
          onGoTo={goTo}
          onOpenFiles={isMobile ? () => setFilesOpen(true) : undefined}
        />
        <ReviewRows
          actions={actions}
          columns={shownColumns}
          isViewed={isViewed}
          items={items}
          onActiveFile={setActiveKey}
          ref={rows}
          source={source}
          stops={changeStops(items)}
          width={width}
        >
          {children}
        </ReviewRows>
      </div>
    </div>
  );
};

type FilesSheetProps = {
  children: ReactNode;
  onOpenChange: (open: boolean) => void;
  open: boolean;
};

const FilesSheet = ({ children, onOpenChange, open }: FilesSheetProps) => {
  const t = useTranslations();
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetPopup closeLabel={t("common.close")} side="inline-start">
        <SheetHeader>
          <SheetTitle>{t("common.files")}</SheetTitle>
        </SheetHeader>
        <SheetPanel className="flex min-h-0 flex-col">{children}</SheetPanel>
      </SheetPopup>
    </Sheet>
  );
};

type ReviewToolbarProps = {
  /** Null where only one column fits. */
  columns: ReviewColumns | null;
  files: readonly ReviewedFile[];
  isViewed: ((file: ReviewedFile) => boolean) | undefined;
  onColumns: (columns: ReviewColumns) => void;
  onGoTo: (direction: "next" | "previous") => void;
  /** Absent where the tree stands beside the files. */
  onOpenFiles: (() => void) | undefined;
};

const ReviewToolbar = ({
  columns,
  files,
  isViewed,
  onColumns,
  onGoTo,
  onOpenFiles,
}: ReviewToolbarProps) => {
  const t = useTranslations();
  const previous = t("folio.previousChange");
  const next = t("folio.nextChange");
  const total = totalChangedLines(files);
  return (
    <div className="flex min-h-10 shrink-0 items-center gap-3 border-b px-3 py-1">
      {onOpenFiles !== undefined && (
        <Button onClick={onOpenFiles} size="sm" variant="outline">
          <FolderTreeIcon />
          {t("common.files")}
        </Button>
      )}
      <p className="flex min-w-0 items-center gap-2 text-sm">
        <TruncatedText>
          {t("knowledge.agentSkills.review.fileCount", { count: files.length })}
        </TruncatedText>
        {total !== null && <ChangedLinesCount {...total} />}
      </p>
      {isViewed !== undefined && (
        <p className="text-muted-foreground hidden text-xs sm:block">
          {t("knowledge.agentSkills.review.viewedCount", {
            total: files.length,
            viewed: files.filter(isViewed).length,
          })}
        </p>
      )}
      <div className="ms-auto flex items-center gap-1">
        {columns !== null && (
          <SegmentedIconToggle
            onChange={onColumns}
            options={[
              {
                icon: AlignJustifyIcon,
                label: t("knowledge.agentSkills.review.oneColumn"),
                value: "one",
              },
              {
                icon: Columns2Icon,
                label: t("statutes.compareSideBySide"),
                value: "two",
              },
            ]}
            value={columns}
          />
        )}
        <Tooltip content={previous} render={<span />}>
          <Button
            aria-label={previous}
            onClick={() => onGoTo("previous")}
            size="icon-sm"
            variant="ghost"
          >
            <ArrowUpIcon />
          </Button>
        </Tooltip>
        <Tooltip content={next} render={<span />}>
          <Button
            aria-label={next}
            onClick={() => onGoTo("next")}
            size="icon-sm"
            variant="ghost"
          >
            <ArrowDownIcon />
          </Button>
        </Tooltip>
      </div>
    </div>
  );
};
