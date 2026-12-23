/** One file is read for up to 20 seconds, after waiting as long for its turn. */
export const LOG_EXPORT_TIMEOUT_MS = 60_000;

type LogExportFile = { downloadUrl: string; fileName: string };

/** What the exports so far delivered, and where the next file goes on. */
export type LogExportProgress = {
  rowCount: number;
  /** The files delivered so far, in the order of the export. */
  files: readonly LogExportFile[];
  cursor: string | null;
};

type LogExportPart = LogExportFile & {
  rowCount: number;
  nextCursor: string | null;
};

/** The rows an export will hold, and the cursor it starts from. */
export type LogExportCount = { rowCount: number; cursor: string };

export type LogExportSource = {
  countRows: (signal: AbortSignal) => Promise<LogExportCount>;
  exportPart: (request: {
    cursor: string;
    /** Counted from 1. */
    part: number;
    signal: AbortSignal;
  }) => Promise<LogExportPart>;
};

export const logExportStart = ({
  cursor,
}: LogExportCount): LogExportProgress => ({ rowCount: 0, files: [], cursor });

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
  while (progress.cursor !== null && !signal.aborted) {
    const part = await exportPart({
      cursor: progress.cursor,
      part: progress.files.length + 1,
      signal,
    });
    if (signal.aborted) {
      return;
    }
    progress = {
      rowCount: progress.rowCount + part.rowCount,
      files: [
        ...progress.files,
        { downloadUrl: part.downloadUrl, fileName: part.fileName },
      ],
      cursor: part.nextCursor,
    };
    onPart(part, progress);
  }
};
