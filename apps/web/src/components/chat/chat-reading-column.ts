import { cn } from "@stll/ui/utils";

/**
 * The one measure a chat thread is read in: 46rem of text, centred. The
 * transcript, its banners, the bottom fade and the composer all take it from
 * here, so every block of the thread shares the same start and end edges and
 * no surface draws a second, narrower right edge inside it.
 */
export const CHAT_READING_COLUMN_CLASS_NAME = "mx-auto w-full max-w-3xl px-4";

/**
 * The composer's row of the same column. Its tray pads the composer box by
 * `p-2`, so the row pads by the rest, and the box lands on the text's edges.
 */
export const CHAT_COMPOSER_COLUMN_CLASS_NAME = "mx-auto w-full max-w-3xl px-2";

/**
 * The widest an answer's table, diagram or code block grows, as
 * `--chat-wide-block-measure` on the transcript column; the text stays at the
 * column's measure. 64rem, centred on the column, and never nearer the pane's
 * edges than the column's own gutters (`px-4` on each side), so a pane too
 * narrow for the column's 48rem leaves no room beyond it and nothing widens.
 * `100cqw` is the pane: the transcript's log box is the nearest container
 * above an answer. Answers outside the thread do not set it, so their blocks
 * stay at their text's width (`WIDE_ANSWER_BLOCKS_CLASS_NAME`).
 */
export const CHAT_WIDE_BLOCK_MEASURE_CLASS_NAME =
  "[--chat-wide-block-measure:min(var(--container-5xl),calc(100cqw_-_2rem))]";

/**
 * The transcript column: the thread's reading column, with the measure its
 * answers' wide blocks may grow to. The thread adds its clearance for the
 * composer (`CHAT_THREAD_TRANSCRIPT_CLASS`).
 */
export const CHAT_TRANSCRIPT_COLUMN_CLASS_NAME = cn(
  CHAT_READING_COLUMN_CLASS_NAME,
  CHAT_WIDE_BLOCK_MEASURE_CLASS_NAME,
  "gap-3",
);

/** The transcript's log box inside the scroll surface. */
export const CHAT_THREAD_CONVERSATION_CLASS = "@container isolate min-h-0";
