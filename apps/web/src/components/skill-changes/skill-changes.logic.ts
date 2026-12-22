import type { ComparedLine, ComparedRun } from "./compare-file.logic";

export type FileChange = "added" | "changed" | "deleted" | "renamed";

/** One side of a file that is not text. */
export type FileSide = { mediaType: string | null; sizeBytes: number };

/** A changed file under review, before its texts are read. */
export type ReviewedFile = {
  change: FileChange;
  content:
    | {
        type: "text";
        /** Both texts together, to weigh a comparison before it is made. */
        chars: number;
        /** Null when nobody counted them. */
        changedLines: { additions: number; deletions: number } | null;
      }
    | { type: "moved" }
    | { type: "other"; after: FileSide | null; before: FileSide | null };
  key: string;
  path: string;
  /** Where a renamed file was before. */
  previousPath: string | null;
  /** Names both contents: another version is another thing to review. */
  version: string;
};

/** Files with more text or more changes than this open on request. */
const LARGE_FILE_CHARS = 200_000;
const LARGE_FILE_CHANGED_LINES = 1500;

export const isLargeFile = ({ content }: ReviewedFile): boolean =>
  content.type === "text" &&
  (content.chars > LARGE_FILE_CHARS ||
    (content.changedLines !== null &&
      content.changedLines.additions + content.changedLines.deletions >
        LARGE_FILE_CHANGED_LINES));

/** Lines one press on a fold brings back. */
export const REVEALED_LINES = 20;

/** How much of a fold the reader brought back, from either end. */
export type RevealedLines = { bottom: number; top: number };

export type ReviewItem = { file: ReviewedFile; key: string } & (
  | { type: "closed" }
  | { type: "end" }
  | {
      type: "fold";
      foldId: string;
      hidden: number;
      /** Which ends stand beside lines the fold can continue. */
      reveals: { bottom: boolean; top: boolean };
    }
  | { type: "header"; open: boolean }
  | { type: "line"; line: ComparedLine; startsChange: boolean }
  | { type: "moved" }
  | { type: "other"; after: FileSide | null; before: FileSide | null }
  | { type: "pending" }
  /** Above lines that could not be compared one by one. */
  | { type: "replaced" }
);

const lineItems = (
  file: ReviewedFile,
  lines: readonly ComparedLine[],
): ReviewItem[] =>
  lines.flatMap((line, index): ReviewItem[] => {
    const former = lines[index - 1]?.change ?? "none";
    const id = String(line.id);
    return [
      ...(line.change === "replaced" && former !== "replaced"
        ? [
            {
              file,
              key: `${file.key}:replaced:${id}`,
              type: "replaced" as const,
            },
          ]
        : []),
      {
        file,
        key: `${file.key}:line:${id}`,
        line,
        startsChange: line.change !== "none" && former === "none",
        type: "line",
      },
    ];
  });

type FileItemsOptions = {
  file: ReviewedFile;
  revealed: ReadonlyMap<string, RevealedLines>;
  runs: readonly ComparedRun[];
};

const comparedItems = ({
  file,
  revealed,
  runs,
}: FileItemsOptions): ReviewItem[] =>
  runs.flatMap((run, index): ReviewItem[] => {
    if (run.type === "shown") {
      return lineItems(file, run.lines);
    }
    const foldId = `${file.key}:fold:${String(run.lines.at(0)?.id)}`;
    const { bottom, top } = revealed.get(foldId) ?? { bottom: 0, top: 0 };
    const hidden = run.lines.length - top - bottom;
    if (hidden <= 0) {
      return lineItems(file, run.lines);
    }
    return [
      ...lineItems(file, run.lines.slice(0, top)),
      {
        file,
        foldId,
        hidden,
        key: foldId,
        reveals: {
          bottom: index < runs.length - 1,
          top: index > 0 || runs.length === 1,
        },
        type: "fold",
      },
      ...lineItems(file, run.lines.slice(run.lines.length - bottom)),
    ];
  });

type ReviewItemsOptions = {
  /** What was compared so far, by file; a file missing here is not read yet. */
  compared: ReadonlyMap<string, readonly ComparedRun[]>;
  files: readonly ReviewedFile[];
  isOpen: (file: ReviewedFile) => boolean;
  revealed: ReadonlyMap<string, RevealedLines>;
};

/** Every row of a review, one file after another. */
export const reviewItems = ({
  compared,
  files,
  isOpen,
  revealed,
}: ReviewItemsOptions): ReviewItem[] => {
  const openItems = (file: ReviewedFile): ReviewItem[] => {
    const { content, key } = file;
    if (content.type === "moved") {
      return [{ file, key: `${key}:moved`, type: "moved" }];
    }
    if (content.type === "other") {
      return [{ ...content, file, key: `${key}:other` }];
    }
    const runs = compared.get(key);
    return runs === undefined
      ? [{ file, key: `${key}:pending`, type: "pending" }]
      : comparedItems({ file, revealed, runs });
  };
  const closedItems = (file: ReviewedFile): ReviewItem[] =>
    isLargeFile(file)
      ? [{ file, key: `${file.key}:closed`, type: "closed" }]
      : [];
  return files.flatMap((file): ReviewItem[] => {
    const open = isOpen(file);
    return [
      { file, key: `${file.key}:header`, open, type: "header" },
      ...(open ? openItems(file) : closedItems(file)),
      { file, key: `${file.key}:end`, type: "end" },
    ];
  });
};

/**
 * The rows "next change" stops at: where a change starts, and the header of a
 * file whose changes are not on screen as lines.
 */
export const changeStops = (items: readonly ReviewItem[]): number[] => {
  const stops: number[] = [];
  let header: number | null = null;
  for (const [index, item] of items.entries()) {
    if (item.type === "header") {
      header = index;
    } else if (item.type === "line" && item.startsChange) {
      stops.push(index);
      header = null;
    } else if (item.type === "end" && header !== null) {
      stops.push(header);
      header = null;
    }
  }
  return stops;
};

type NextStopOptions = {
  direction: "next" | "previous";
  /** The stop the reader was brought to, while it is still on screen. */
  from: number | null;
  stops: readonly number[];
  visible: { endIndex: number; startIndex: number };
};

/** The change after or before the one on screen; null past either end. */
export const nextStop = ({
  direction,
  from,
  stops,
  visible,
}: NextStopOptions): number | null => {
  const onScreen =
    from !== null && from >= visible.startIndex && from <= visible.endIndex;
  if (direction === "next") {
    const after = onScreen ? from : visible.startIndex - 1;
    return stops.find((index) => index > after) ?? null;
  }
  const before = onScreen ? from : visible.startIndex;
  return stops.findLast((index) => index < before) ?? null;
};

/** Changed lines over all files; null where one is too long to be counted. */
export const totalChangedLines = (files: readonly ReviewedFile[]) => {
  const total = { additions: 0, deletions: 0 };
  for (const { content } of files) {
    if (content.type !== "text") {
      continue;
    }
    if (content.changedLines === null) {
      return null;
    }
    total.additions += content.changedLines.additions;
    total.deletions += content.changedLines.deletions;
  }
  return total;
};

/** A line as one version has it: without what only the other one holds. */
export const columnSegments = (
  { segments }: Pick<ComparedLine, "segments">,
  side: "after" | "before",
) => {
  const other = side === "before" ? "insert" : "delete";
  return segments.filter(({ type }) => type !== other);
};
