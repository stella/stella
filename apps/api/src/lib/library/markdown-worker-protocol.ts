import * as v from "valibot";

import { markdownBookSchema, readMarkdownBook } from "./markdown-book";

/** The extraction worker's mode that reads a book in Markdown. */
export const LIBRARY_MARKDOWN_WORKER_MODE = "library-markdown";

export const markdownWorkerReplySchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.variant("type", [
    v.strictObject({ type: v.literal("book"), book: markdownBookSchema }),
    /** The file is not one the reader takes; the message is for its author. */
    v.strictObject({ type: v.literal("rejected"), message: v.string() }),
  ]),
);
export type MarkdownWorkerReply = v.InferOutput<
  typeof markdownWorkerReplySchema
>;

/** What the worker answers for one file. */
export const markdownWorkerReplyOf = (
  bytes: Uint8Array,
  readerOrigins: ReadonlySet<string>,
): MarkdownWorkerReply => {
  const book = readMarkdownBook(bytes, readerOrigins);
  return book.isOk()
    ? { type: "book", book: book.value }
    : { type: "rejected", message: book.error.message };
};
