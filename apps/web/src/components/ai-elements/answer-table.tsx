import { useContext, useRef, useState } from "react";
import type {
  ComponentProps,
  PropsWithChildren,
  ReactNode,
  RefObject,
} from "react";

import { Result } from "better-result";
import type { Element } from "hast";
import { extractTableDataFromElement, StreamdownContext } from "streamdown";
import { useTranslations } from "use-intl";

import {
  CSV_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { Dialog, DIALOG_MOBILE_LAYOUT, DialogPopup } from "@stll/ui/dialog";
import { useLatestCallback } from "@stll/ui/effects";
import {
  AlignJustifyIcon,
  CopyFromMenuIcon,
  DownloadIcon,
  EllipsisIcon,
  FileTextIcon,
  Maximize2Icon,
  WrapTextIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { SegmentedIconToggle } from "@stll/ui/segmented-icon-toggle";
import { Separator } from "@stll/ui/separator";
import { SIDEWAYS_SCROLLER_PROPS } from "@stll/ui/sideways-scroller";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";
import { cn } from "@stll/ui/utils";

import {
  type AnswerTableTextMode,
  useAnswerTableTextModeStore,
} from "@/components/ai-elements/answer-table-text-mode-store";
import {
  answerSpreadsheet,
  answerTableEdges,
  answerTableShape,
  answerTableText,
  type AnswerTableTextFormat,
} from "@/components/ai-elements/answer-table.logic";
import {
  AnswerTreeIds,
  useAnswerTreeIdPrefix,
} from "@/components/ai-elements/message-response-link-ids";
import { answerTableOrdinal } from "@/components/chat/rehype-number-answer-links";
import {
  CopyControlFeedback,
  useCopyControl,
  useCopyControlLabel,
} from "@/components/copy-control";
import {
  ExportFormatIcon,
  SPREADSHEET_EXPORT_FORMATS,
} from "@/components/table-export-formats";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { downloadFile } from "@/lib/utils";

/** What the markdown renderer hands an element: its props and parsed node. */
type MarkdownProps<Tag extends "table" | "thead" | "tbody" | "tr"> = Omit<
  ComponentProps<Tag>,
  "className"
> & { className?: string | undefined; node?: Element | undefined };
// The renderer turns a column's alignment into an inline style, never into
// the obsolete `align` attribute the table cells type differently.
type MarkdownCellProps<Tag extends "th" | "td"> = Omit<
  ComponentProps<Tag>,
  "align" | "className"
> & { className?: string | undefined; node?: Element | undefined };

/** A markdown table as the renderer hands it over. */
export type MarkdownTableProps = MarkdownProps<"table">;

export type AnswerTableProps = MarkdownTableProps & {
  /** Controls for this table placed in its header strip (a chart toggle). */
  actions?: ReactNode;
  /** A line between the header strip and the table, such as a status. */
  notice?: ReactNode;
  /**
   * Shown in place of the table while set (a chart of it). The table stays
   * mounted, so copy and download still read it.
   */
  view?: ReactNode;
};

/**
 * The base of the fixed ids a table's header controls take, or undefined
 * where they generate their own. React's generated ids count every mount on
 * the page, so a streamed answer and the same answer rendered whole would
 * name the controls differently, outside the answer's namespace. The base
 * comes from the table's place instead: the tree it was parsed in and its
 * number among that tree's tables, as answer links take theirs.
 */
export const useAnswerTableIdBase = (
  node: Element | undefined,
): string | undefined => {
  const prefix = useAnswerTreeIdPrefix();
  const ordinal = answerTableOrdinal(node);
  return prefix === undefined || ordinal === undefined
    ? undefined
    : `${prefix}-table-${ordinal}`;
};

/** One control's id under a base, when there is one. */
export const answerTableControlId = (
  base: string | undefined,
  control: string,
): string | undefined =>
  base === undefined ? undefined : `${base}-${control}`;

/**
 * Every markdown table in an answer: one card with one header strip that
 * holds the table's size and all of its actions, then the table. Cells wrap
 * by default; single-line mode keeps each cell on one line and scrolls the
 * table sideways, fading the edge that has more to show. The whole table is
 * always shown: it is part of the answer, so it never collapses.
 */
export const AnswerTable = ({
  actions,
  children,
  className: _className,
  node,
  notice,
  view,
  ...props
}: AnswerTableProps) => {
  const t = useTranslations();
  const { isAnimating } = useContext(StreamdownContext);
  const mode = useAnswerTableTextModeStore((state) => state.mode);
  const [tools, setTools] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const tableRef = useRef<HTMLTableElement>(null);
  const dialogTableRef = useRef<HTMLTableElement>(null);
  const shape = answerTableShape(node);
  const label =
    shape === null ? null : t("chat.answerTable.size", { ...shape });
  const showsView = view !== undefined && view !== null;
  const streaming = useLatestCallback(() => isAnimating);
  const idBase = useAnswerTableIdBase(node);

  return (
    <div
      className="group/answer-table relative isolate my-4 min-w-0 pointer-fine:mt-0"
      data-alternate-view={showsView || undefined}
      data-slot="answer-table"
      data-streamdown="table-wrapper"
      data-text-mode={mode}
    >
      <div className="absolute end-1 top-1 z-50 flex items-center justify-end pointer-fine:hidden">
        <Button
          aria-expanded={tools}
          id={answerTableControlId(idBase, "actions")}
          aria-label={t("common.actions")}
          onClick={() => setTools(!tools)}
          size="icon-xs"
          variant="ghost"
        >
          <EllipsisIcon />
        </Button>
      </div>
      <div
        className={cn(
          "pointer-coarse:pe-8",
          !tools &&
            "hidden pointer-coarse:opacity-100 pointer-fine:block pointer-fine:opacity-0 pointer-fine:group-focus-within/answer-table:opacity-100 pointer-fine:group-hover/answer-table:opacity-100",
        )}
      >
        <AnswerTableHeader
          actions={actions}
          disabled={isAnimating}
          idBase={idBase}
          label={label}
          mode={showsView ? null : mode}
          onFullscreen={() => setFullscreen(true)}
          tableRef={tableRef}
        />
      </div>
      <div className="bg-card overflow-hidden rounded-lg border">
        {notice}
        {view}
        <div
          className="pointer-coarse:[&_th:last-child]:pe-10"
          hidden={showsView}
        >
          <AnswerTableFrame followsStream={streaming} placement="inline">
            <Table
              cellText={mode}
              data-streamdown="table"
              density="prose"
              ref={tableRef}
              scroll="parent"
              {...props}
            >
              {children}
            </Table>
          </AnswerTableFrame>
        </div>
      </div>
      <Dialog onOpenChange={setFullscreen} open={fullscreen}>
        <DialogPopup
          aria-label={t("chat.answerTable.fullscreenTitle")}
          className="h-[calc(100dvh-4rem)] max-w-[min(96rem,calc(100vw-4rem))]"
          mobileLayout={DIALOG_MOBILE_LAYOUT.fullscreen}
        >
          <AnswerTableHeader
            disabled={isAnimating}
            label={label}
            mode={mode}
            tableRef={dialogTableRef}
          />
          <AnswerTableFrame followsStream={streaming} placement="fullscreen">
            {/* The second rendering of the answer's links takes ids of its
                own, so the open dialog repeats none of the answer's. */}
            <AnswerTreeIds prefix={undefined}>
              <Table
                cellText={mode}
                data-streamdown="table"
                density="prose"
                ref={dialogTableRef}
                scroll="parent"
                {...props}
              >
                {children}
              </Table>
            </AnswerTreeIds>
          </AnswerTableFrame>
        </DialogPopup>
      </Dialog>
    </div>
  );
};

/** The header row stays in view while the rows scroll under it. */
export const AnswerTableHead = ({
  className: _className,
  node: _node,
  ...props
}: MarkdownProps<"thead">) => (
  <TableHeader data-streamdown="table-header" sticky {...props} />
);

export const AnswerTableBody = ({
  className: _className,
  node: _node,
  ...props
}: MarkdownProps<"tbody">) => (
  <TableBody data-streamdown="table-body" {...props} />
);

export const AnswerTableRow = ({
  className: _className,
  node: _node,
  ...props
}: MarkdownProps<"tr">) => <TableRow data-streamdown="table-row" {...props} />;

export const AnswerTableHeaderCell = ({
  children,
  className: _className,
  node: _node,
  ...props
}: MarkdownCellProps<"th">) => (
  <TableHead data-streamdown="table-header-cell" {...props}>
    {/* The label holds to the visible start of its column while the table
        scrolls sideways, so a wide column never shows an empty header. It
        stays inside its own cell, which takes its width from the column. */}
    <span className="sticky start-3 inline-block max-w-full">{children}</span>
  </TableHead>
);

export const AnswerTableCell = ({
  className: _className,
  node: _node,
  ...props
}: MarkdownCellProps<"td">) => (
  <TableCell data-streamdown="table-cell" {...props} />
);

const COPY_FORMATS = [
  { format: "md", name: "Markdown" },
  { format: "csv", name: "CSV" },
  { format: "tsv", name: "TSV" },
] as const satisfies readonly { format: AnswerTableTextFormat; name: string }[];

const DOWNLOAD_FORMATS = [
  ...SPREADSHEET_EXPORT_FORMATS,
  { format: "md", name: "Markdown", icon: FileTextIcon },
] as const;

type DownloadFormat = (typeof DOWNLOAD_FORMATS)[number]["format"];

const TEXT_MODE_OPTIONS = [
  { mode: "wrap", icon: WrapTextIcon, labelKey: "chat.answerTable.wrap" },
  {
    mode: "single-line",
    icon: AlignJustifyIcon,
    labelKey: "chat.answerTable.singleLine",
  },
] as const satisfies readonly {
  mode: AnswerTableTextMode;
  icon: typeof WrapTextIcon;
  labelKey: TranslationKey;
}[];

type AnswerTableHeaderProps = {
  actions?: ReactNode;
  /** While the answer streams the table is incomplete, so nothing acts on it. */
  disabled: boolean;
  /**
   * The base of the controls' fixed ids (`useAnswerTableIdBase`); absent in
   * the full-screen view, whose controls must not repeat the inline ones.
   */
  idBase?: string | undefined;
  label: string | null;
  /** The text mode control, or `null` while something else shows. */
  mode: AnswerTableTextMode | null;
  /** Absent inside the full-screen view itself. */
  onFullscreen?: () => void;
  tableRef: RefObject<HTMLTableElement | null>;
};

const buildWorkbook = async (data: ReturnType<typeof answerSpreadsheet>) =>
  await Result.tryPromise(async () => {
    const { tableToXlsx } = await import("@stll/spreadsheet/xlsx");
    return tableToXlsx(data, { worksheetName: "Table" });
  }).then(Result.flatten);

const AnswerTableHeader = ({
  actions,
  disabled,
  idBase,
  label,
  mode,
  onFullscreen,
  tableRef,
}: AnswerTableHeaderProps) => {
  const t = useTranslations();
  const setMode = useAnswerTableTextModeStore((state) => state.setMode);
  const [exporting, setExporting] = useState<DownloadFormat | null>(null);
  const download = async (format: DownloadFormat) => {
    const table = tableRef.current;
    if (table === null) {
      return;
    }
    if (format !== "xlsx") {
      const type = format === "csv" ? CSV_MIME_TYPE : MARKDOWN_MIME_TYPE;
      downloadFile(
        new Blob([answerTableText(table, format)], { type }),
        `table.${format}`,
        "non-word",
      );
      return;
    }
    const data = answerSpreadsheet(extractTableDataFromElement(table));
    setExporting(format);
    const workbook = await buildWorkbook(data);
    setExporting(null);
    if (workbook.isErr()) {
      notifyUserError(workbook.error, t("workspaces.views.exportFailed"));
      return;
    }
    downloadFile(
      new Blob([workbook.value], { type: XLSX_MIME_TYPE }),
      "table.xlsx",
      "non-word",
    );
  };
  // Each format writes a different text, so only a chosen one confirms.
  const copy = useCopyControl({ confirmation: "in-place" });
  const copyLabel = useCopyControlLabel(copy, t("chat.answerTable.copy"));
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-end gap-x-3 gap-y-1 px-3 py-1.5 select-none",
        // The full-screen view's close button sits in its top corner.
        onFullscreen === undefined
          ? "border-b py-2.5 pe-12"
          : "pointer-fine:py-0.5",
      )}
      data-slot="answer-table-header"
    >
      {label !== null && (
        <span className="text-muted-foreground me-auto text-xs tabular-nums">
          {label}
        </span>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {actions}
        {mode !== null && (
          <SegmentedIconToggle
            onChange={setMode}
            options={TEXT_MODE_OPTIONS.map((option) => ({
              id: answerTableControlId(idBase, `mode-${option.mode}`),
              value: option.mode,
              icon: option.icon,
              label: t(option.labelKey),
            }))}
            value={mode}
          />
        )}
        <Separator className="mx-1 h-4" orientation="vertical" />
        <Menu>
          <MenuTrigger
            disabled={disabled}
            id={answerTableControlId(idBase, "copy")}
            render={
              <Button
                aria-label={copyLabel}
                data-copied={copy.copied ? "" : undefined}
                size="icon-xs"
                variant="ghost"
              />
            }
            tooltip={copyLabel}
          >
            <CopyControlFeedback
              control={copy}
              icon={CopyFromMenuIcon}
              iconOnly
            />
          </MenuTrigger>
          <MenuPopup align="end">
            {COPY_FORMATS.map(({ format, name }) => (
              <MenuItem
                key={format}
                onClick={() => {
                  const table = tableRef.current;
                  if (table === null) {
                    return;
                  }
                  detached(
                    copy.copy({
                      plain: answerTableText(table, format),
                      html: table.outerHTML,
                    }),
                    "answer-table.copy",
                  );
                }}
              >
                {t("chat.answerTable.copyAs", { format: name })}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
        <Menu>
          <MenuTrigger
            disabled={disabled || exporting !== null}
            id={answerTableControlId(idBase, "download")}
            render={
              <Button
                aria-label={t("chat.answerTable.download")}
                size="icon-xs"
                variant="ghost"
              />
            }
            tooltip={t("chat.answerTable.download")}
          >
            {exporting === null ? (
              <DownloadIcon aria-hidden="true" />
            ) : (
              <Loader size="sm" label={t("common.loading")} />
            )}
          </MenuTrigger>
          <MenuPopup align="end">
            {DOWNLOAD_FORMATS.map(({ format, name, icon }) => (
              <MenuItem
                key={format}
                disabled={exporting !== null}
                onClick={() =>
                  detached(download(format), "answer-table.download")
                }
              >
                <ExportFormatIcon Icon={icon} pending={exporting === format} />
                {t("chat.answerTable.downloadAs", { format: name })}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
        {onFullscreen !== undefined && (
          <ToolbarIconAction
            density="toolbar"
            disabled={disabled}
            icon={<Maximize2Icon aria-hidden="true" />}
            id={answerTableControlId(idBase, "fullscreen")}
            label={t("chat.answerTable.fullscreen")}
            onClick={onFullscreen}
          />
        )}
      </div>
    </div>
  );
};

/**
 * Where a frame sits: `inline` in the answer, capped to a comfortable height
 * with full screen as the way to see everything; `fullscreen` fills the
 * dialog.
 */
type FramePlacement = "inline" | "fullscreen";

const FRAME_CLASS = {
  inline: "relative",
  fullscreen: "relative flex min-h-0 flex-1 flex-col",
} as const satisfies Record<FramePlacement, string>;

const SCROLLER_CLASS = {
  inline: "max-h-[min(60svh,32rem)] overflow-auto",
  fullscreen: "min-h-0 flex-1 overflow-auto",
} as const satisfies Record<FramePlacement, string>;

// The fades are painted in the surface behind the table: the answer's card,
// or the dialog.
const FADE_FROM_CLASS = {
  inline: "from-card",
  fullscreen: "from-popover",
} as const satisfies Record<FramePlacement, string>;

const FADE_CLASS =
  "pointer-events-none absolute opacity-0 transition-opacity duration-150 ease-out motion-reduce:transition-none";

type AnswerTableFrameProps = PropsWithChildren<{
  /** Whether the answer is still streaming rows into the table. */
  followsStream: () => boolean;
  placement: FramePlacement;
}>;

/**
 * The table's scroller and its edge fades. Each fade shows only while there
 * is more of the table past that edge; the top and side fades start below the
 * sticky header, so a column heading is never faded out.
 */
const AnswerTableFrame = ({
  children,
  followsStream,
  placement,
}: AnswerTableFrameProps) => {
  const scrollerRef = (scroller: HTMLDivElement | null) => {
    const frame = scroller?.parentElement;
    if (scroller === null || frame === null || frame === undefined) {
      return undefined;
    }
    let frameRequest = 0;
    let atEnd = true;
    const measure = () => {
      frameRequest = 0;
      writeFrameEdges(frame, scroller);
    };
    const schedule = () => {
      if (frameRequest === 0) {
        frameRequest = requestAnimationFrame(measure);
      }
    };
    const onScroll = () => {
      atEnd = !answerTableEdges(scroller).below;
      schedule();
    };
    // While the answer streams into a table taller than its frame, the frame
    // follows the newest row unless the reader scrolled away from it.
    const resizes = new ResizeObserver(() => {
      if (atEnd && followsStream()) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      schedule();
    });
    resizes.observe(scroller);
    if (scroller.firstElementChild !== null) {
      resizes.observe(scroller.firstElementChild);
    }
    scroller.addEventListener("scroll", onScroll, { passive: true });
    measure();
    return () => {
      cancelAnimationFrame(frameRequest);
      scroller.removeEventListener("scroll", onScroll);
      resizes.disconnect();
    };
  };
  const from = FADE_FROM_CLASS[placement];
  return (
    <div className={cn("group/frame", FRAME_CLASS[placement])}>
      <div
        className={cn(SCROLLER_CLASS[placement])}
        data-slot="answer-table-scroller"
        ref={scrollerRef}
        // A wide answer table scrolls its columns inside the card.
        {...SIDEWAYS_SCROLLER_PROPS}
      >
        {children}
      </div>
      <div
        aria-hidden="true"
        className={cn(
          FADE_CLASS,
          from,
          "inset-x-0 top-(--answer-table-head,0px) h-6 bg-linear-to-b group-data-[more-above]/frame:opacity-100",
        )}
        data-slot="answer-table-fade-above"
      />
      <div
        aria-hidden="true"
        className={cn(
          FADE_CLASS,
          from,
          "inset-x-0 bottom-0 h-8 bg-linear-to-t group-data-[more-below]/frame:opacity-100",
        )}
        data-slot="answer-table-fade-below"
      />
      <div
        aria-hidden="true"
        className={cn(
          FADE_CLASS,
          from,
          "start-0 top-(--answer-table-head,0px) bottom-0 w-6 group-data-[more-start]/frame:opacity-100 ltr:bg-linear-to-r rtl:bg-linear-to-l",
        )}
        data-slot="answer-table-fade-start"
      />
      <div
        aria-hidden="true"
        className={cn(
          FADE_CLASS,
          from,
          "end-0 top-(--answer-table-head,0px) bottom-0 w-6 group-data-[more-end]/frame:opacity-100 ltr:bg-linear-to-l rtl:bg-linear-to-r",
        )}
        data-slot="answer-table-fade-end"
      />
    </div>
  );
};

/** Writes which edges have more table past them, only when that changes. */
const writeFrameEdges = (frame: HTMLElement, scroller: HTMLElement) => {
  const edges = answerTableEdges(scroller);
  frame.toggleAttribute("data-more-above", edges.above);
  frame.toggleAttribute("data-more-below", edges.below);
  frame.toggleAttribute("data-more-start", edges.start);
  frame.toggleAttribute("data-more-end", edges.end);
  const head = scroller.querySelector("thead");
  const headHeight = `${head?.offsetHeight ?? 0}px`;
  if (frame.style.getPropertyValue("--answer-table-head") !== headHeight) {
    frame.style.setProperty("--answer-table-head", headHeight);
  }
};
