import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { decodeUtf8 } from "@stll/mojibake/declared-charset";

import type { LibraryShardNote } from "@/api/db/schema";
import { arrayOrEmpty } from "@/api/lib/array";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { LIMITS } from "@/api/lib/limits";
import { getAppOrigins } from "@/api/lib/mcp-connectors/app-urls";
import { runExtractionBinaryWorker } from "@/api/lib/search/extract-content";

import { createBookSections, type ShardOptions } from "./book-sections";
import { buildTocTree, type IngestedLibraryBook } from "./ingest-docx";
import type { MarkdownBook } from "./markdown-book";
import {
  LIBRARY_MARKDOWN_WORKER_MODE,
  markdownWorkerReplySchema,
} from "./markdown-worker-protocol";
import type { SectionActScope } from "./section-statements";

export const LIBRARY_MARKDOWN_PROCESSOR_VERSION = 1;

const MAX_WORKER_REPLY_BYTES = 64 * 1024 * 1024;
/** How much of a book's first words names a text that has no heading. */
const OPENING_WORDS_LENGTH = 80;

export class IngestMarkdownError extends TaggedError("IngestMarkdownError")<{
  message: string;
  cause?: unknown;
}> {}

const markdownError = (message: string, cause?: unknown) =>
  new IngestMarkdownError({ message, cause });

/** Parses a book in the extraction worker, which bounds its time and memory. */
export const parseMarkdownBook = async (
  file: ScannedFile,
): Promise<Result<MarkdownBook, IngestMarkdownError>> => {
  const reply = await runExtractionBinaryWorker({
    zipNameCodePage: null,
    args: [
      LIBRARY_MARKDOWN_WORKER_MODE,
      String(LIMITS.extractedContentMaxChars),
      ...getAppOrigins(),
    ],
    stdin: new Blob([file.bytes]),
    timeoutMs: LIMITS.extractionTimeoutMs,
    maxOutputBytes: MAX_WORKER_REPLY_BYTES,
  });
  if (Result.isError(reply)) {
    return Result.err(
      markdownError("The Markdown file could not be read", reply.error),
    );
  }
  const parsed = v.safeParse(
    markdownWorkerReplySchema,
    decodeUtf8(reply.value),
  );
  if (!parsed.success) {
    return Result.err(
      markdownError("The Markdown reader gave an unexpected answer"),
    );
  }
  return parsed.output.type === "book"
    ? Result.ok(parsed.output.book)
    : Result.err(markdownError(parsed.output.message));
};

/** The notes a section's blocks refer to, with those the notes refer to. */
const notesOf = (
  blocks: readonly { id: string }[],
  noteIdsByBlock: ReadonlyMap<string, readonly string[]>,
  notes: ReadonlyMap<string, MarkdownBook["notes"][number]>,
): LibraryShardNote[] => {
  const cited = new Set(
    blocks.flatMap(({ id }) => arrayOrEmpty(noteIdsByBlock.get(id))),
  );
  // A set visits what is added to it on the way.
  for (const noteId of cited) {
    for (const next of arrayOrEmpty(notes.get(noteId)?.noteIds)) {
      cited.add(next);
    }
  }
  return [...cited].map((noteId) => {
    const { label, blocks: noteBlocks } =
      notes.get(noteId) ?? panic("A cited note is missing");
    return { noteId, kind: "footnote", label, blocks: noteBlocks };
  });
};

const actScopeOf = ({
  commentsOn,
}: MarkdownBook["description"]): SectionActScope => {
  switch (commentsOn.type) {
    case "not_stated":
      return { type: "edition" };
    case "act":
      return { type: "act", eli: commentsOn.eli };
    case "unreadable":
      return { type: "none" };
    default:
      commentsOn satisfies never;
      return panic("Unhandled commented act");
  }
};

export const ingestParsedMarkdown = (
  {
    description,
    blocks,
    notes,
    noteIdsByBlock,
    links,
    codeSpans,
    unusedNotes,
  }: MarkdownBook,
  shards: ShardOptions = {},
): Result<IngestedLibraryBook, IngestMarkdownError> => {
  const { sections, appendChapter } = createBookSections("section", shards);
  appendChapter({
    items: blocks,
    fallbackTitle:
      description.title ??
      blocks.at(0)?.plainText.slice(0, OPENING_WORDS_LENGTH) ??
      "",
    blockOf: (block) => block,
    headingOf: (block) =>
      block.type === "heading"
        ? { title: block.plainText, level: block.level }
        : undefined,
  });
  if (sections.length === 0) {
    return Result.err(markdownError("The Markdown file has no readable text"));
  }
  const noteById = new Map(notes.map((note) => [note.noteId, note]));
  const noteIds = new Map(noteIdsByBlock);
  const linksByBlock = Map.groupBy(links, ({ blockId }) => blockId);
  const codeByBlock = Map.groupBy(codeSpans, ({ blockId }) => blockId);
  for (const section of sections) {
    section.notes = notesOf(section.blocks, noteIds, noteById);
    const blockIds = [
      ...section.blocks,
      ...section.notes.flatMap((note) => note.blocks),
    ].map(({ id }) => id);
    section.stated = {
      links: blockIds.flatMap((id) => arrayOrEmpty(linksByBlock.get(id))),
      codeSpans: blockIds.flatMap((id) => arrayOrEmpty(codeByBlock.get(id))),
      lawDay: description.lawAsOf.type,
      actScope: actScopeOf(description),
    };
    section.plainText = [
      section.plainText,
      ...section.notes.flatMap((note) =>
        note.blocks.map(({ plainText }) => plainText),
      ),
    ].join("\n\n");
  }
  const warnings = [
    ...(unusedNotes > 0
      ? [`${String(unusedNotes)} note(s) nothing refers to were left out.`]
      : []),
    ...description.problems.map(
      ({ field, line }) =>
        `Front matter could not be used on line ${String(line)}: ${field}.`,
    ),
  ];
  return Result.ok({
    sections,
    toc: buildTocTree(sections),
    completenessManifest: {
      sourceFormat: "markdown",
      expectedUnits: blocks.length,
      extractedUnits: blocks.length,
      sectionCount: sections.length,
      blockCount: blocks.length,
      footnoteCount: notes.length,
      endnoteCount: 0,
      truncated: false,
      warnings,
    },
  });
};

export const ingestMarkdownBook = async (
  file: ScannedFile,
): Promise<Result<IngestedLibraryBook, IngestMarkdownError>> => {
  const book = await parseMarkdownBook(file);
  return book.andThen((parsed) => ingestParsedMarkdown(parsed));
};
