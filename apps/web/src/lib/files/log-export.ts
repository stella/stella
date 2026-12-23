/** One file is read for up to 20 seconds, after waiting as long for its turn. */
export const LOG_EXPORT_TIMEOUT_MS = 60_000;

/** What the exports so far delivered, and where the next file goes on. */
export type LogExportProgress = {
  rowCount: number;
  /** The files delivered so far. */
  files: number;
  cursor: string | null;
};

type LogExportPart = {
  downloadUrl: string;
  rowCount: number;
  nextCursor: string | null;
};

export type LogExportSource = {
  countRows: (signal: AbortSignal) => Promise<number>;
  exportPart: (request: {
    cursor: string | null;
    /** Counted from 1. */
    part: number;
    signal: AbortSignal;
  }) => Promise<LogExportPart>;
};

export const LOG_EXPORT_START: LogExportProgress = {
  rowCount: 0,
  files: 0,
  cursor: null,
};

type RunLogExportOptions = Pick<LogExportSource, "exportPart"> & {
  /** What an earlier run delivered before it failed; those files stay. */
  from: LogExportProgress;
  signal: AbortSignal;
  /** Takes each file as it arrives, with all that was delivered so far. */
  onPart: (part: LogExportPart, progress: LogExportProgress) => void;
};

/** Asks for one file after the other until the export holds every entry. */
export const runLogExport = async ({
  exportPart,
  from,
  signal,
  onPart,
}: RunLogExportOptions): Promise<void> => {
  let progress = from;
  do {
    const part = await exportPart({
      cursor: progress.cursor,
      part: progress.files + 1,
      signal,
    });
    if (signal.aborted) {
      return;
    }
    progress = {
      rowCount: progress.rowCount + part.rowCount,
      files: progress.files + 1,
      cursor: part.nextCursor,
    };
    onPart(part, progress);
  } while (progress.cursor !== null && !signal.aborted);
};
