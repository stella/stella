import { Result, TaggedError } from "better-result";

import {
  DOCX_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import {
  getDocumentText,
  getEndnoteText,
  getFootnoteText,
  getHeaderFooterText,
} from "@stll/folio-core/docx/storyPlainText";
import { createDocx, createEmptyDocument } from "@stll/folio-react";
import type { Document, DocxEditorRef } from "@stll/folio-react";

type ShownDocument = {
  content: { size: number };
  textBetween: (
    from: number,
    to: number,
    blockSeparator: string,
    leafText: string,
  ) => string;
};

/** What building a copy asks of the editor. */
export type CopiedEditor = Pick<DocxEditorRef, "getDocument"> & {
  getEditorRef: () => {
    getState: () => { doc: ShownDocument } | null;
  } | null;
};

type UnsavedCopyFormat = "docx" | "editor-state";

export type UnsavedCopyFile = {
  format: UnsavedCopyFormat;
  file: File;
  /** What the person can keep themselves when no server takes the copy. */
  download: File | null;
};

class UnsavedCopyError extends TaggedError("UnsavedCopyError")<{
  message: string;
  cause?: unknown;
}> {}

const STATE_VERSION = 1;
const STATE_MIME_TYPE = "application/json";
/** Marks a value JSON has no form for; a document never has this key. */
const TAG = "$stella";

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary);
};

const decodeBase64 = (encoded: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(encoded), (character) => character.codePointAt(0) ?? 0);

/** A document as plain JSON: its maps, dates and pictures keep their kind. */
export const encodeState = (value: unknown): unknown => {
  if (value instanceof Map) {
    return {
      [TAG]: "map",
      value: Array.from(value, ([key, entry]) => [
        encodeState(key),
        encodeState(entry),
      ]),
    };
  }
  if (value instanceof Set) {
    return { [TAG]: "set", value: Array.from(value, encodeState) };
  }
  if (value instanceof Date) {
    return { [TAG]: "date", value: value.getTime() };
  }
  if (value instanceof ArrayBuffer) {
    return { [TAG]: "buffer", value: encodeBase64(new Uint8Array(value)) };
  }
  if (value instanceof Uint8Array) {
    return { [TAG]: "bytes", value: encodeBase64(value) };
  }
  if (Array.isArray(value)) {
    return value.map(encodeState);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, encodeState(entry)]),
    );
  }
  return value;
};

const decodeTagged = (tag: unknown, value: unknown): unknown => {
  switch (tag) {
    case "map":
      return new Map(
        Array.isArray(value)
          ? value.map((pair: unknown) =>
              Array.isArray(pair)
                ? ([decodeState(pair[0]), decodeState(pair[1])] as const)
                : ([undefined, undefined] as const),
            )
          : [],
      );
    case "set":
      return new Set(Array.isArray(value) ? value.map(decodeState) : []);
    case "date":
      return typeof value === "number" ? new Date(value) : value;
    case "buffer":
      return decodeBase64(String(value)).buffer;
    case "bytes":
      return decodeBase64(String(value));
    default:
      return value;
  }
};

export const decodeState = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(decodeState);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (TAG in value) {
    return decodeTagged(value[TAG], "value" in value ? value.value : null);
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, decodeState(entry)]),
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isDocument = (value: unknown): value is Document =>
  isRecord(value) &&
  isRecord(value["package"]) &&
  isRecord(value["package"]["document"]) &&
  Array.isArray(value["package"]["document"]["content"]);

/**
 * The words alone, one line per paragraph: what is left when all else fails.
 * Null when the editor shows no document, which is not an empty one.
 */
const plainLines = (editor: CopiedEditor): string[] | null => {
  const shown = editor.getEditorRef()?.getState()?.doc;
  return shown === undefined
    ? null
    : shown.textBetween(0, shown.content.size, "\n", "\n").split("\n");
};

/**
 * The document without the file it came from: written from it, a file is built
 * anew instead of repeating the write that failed.
 */
const detachedDocument = (editor: CopiedEditor): Document | null => {
  const shown = editor.getDocument();
  if (shown === null) {
    return null;
  }
  const { originalBuffer: _source, ...document } = shown;
  return document;
};

const buildDocx = async (document: Document, fileName: string) =>
  await Result.tryPromise({
    try: async () =>
      new File([await createDocx(document)], fileName, {
        type: DOCX_MIME_TYPE,
      }),
    catch: (cause) =>
      new UnsavedCopyError({ message: "No file could be built", cause }),
  });

/** The live text may be unavailable even while the document holds paragraphs. */
const readableWords = (lines: string[] | null, document: Document | null) => {
  const live = lines?.join("\n") ?? "";
  if (!document) {
    return { body: live, words: live, complete: lines !== null };
  }
  const pkg = document.package;
  let complete = true;
  const readStory = (read: () => string) => {
    const story = Result.try(read);
    if (Result.isError(story)) {
      complete = false;
      return "";
    }
    return story.value;
  };
  const body = live.trim()
    ? live
    : readStory(() => getDocumentText(pkg.document));
  const parts: string[] = [];
  const append = (read: () => string) => {
    const text = readStory(read);
    if (text.trim()) {
      parts.push(text);
    }
  };
  if (pkg.headers instanceof Map) {
    for (const header of pkg.headers.values()) {
      append(() => getHeaderFooterText(header));
    }
  }
  append(() => body);
  if (Array.isArray(pkg.footnotes)) {
    for (const note of pkg.footnotes) {
      append(() => getFootnoteText(note));
    }
  }
  if (Array.isArray(pkg.endnotes)) {
    for (const note of pkg.endnotes) {
      append(() => getEndnoteText(note));
    }
  }
  if (pkg.footers instanceof Map) {
    for (const footer of pkg.footers.values()) {
      append(() => getHeaderFooterText(footer));
    }
  }
  return { body, complete, words: parts.join("\n\n") };
};

const textDownload = (words: string, fileName: string) =>
  words.trim()
    ? new File([words], `${fileName}.txt`, { type: PLAIN_TEXT_MIME_TYPE })
    : null;

const buildStateCopy = (
  editor: CopiedEditor,
  document: Document | null,
  fileName: string,
): Result<UnsavedCopyFile, UnsavedCopyError> => {
  const read = Result.try(() => plainLines(editor)).unwrapOr(null);
  const { body, complete, words } = readableWords(read, document);
  const state = { version: STATE_VERSION, lines: body.split("\n") };
  const whole = Result.try(() =>
    JSON.stringify({ ...state, document: encodeState(document) }),
  );
  const encoded = whole.unwrapOr(
    JSON.stringify({ ...state, lines: words.split("\n"), document: null }),
  );
  if (
    (!complete || words.trim().length === 0) &&
    (document === null || Result.isError(whole))
  ) {
    return Result.err(
      new UnsavedCopyError({ message: "No complete document or text to keep" }),
    );
  }
  return Result.ok({
    format: "editor-state",
    file: new File([encoded], fileName, { type: STATE_MIME_TYPE }),
    download: textDownload(words, fileName),
  } as const);
};

/**
 * The copies of an editor that could not write its document, best first: a
 * file built from nothing but the open document, then the open document as the
 * editor keeps it. An error means that not even its words could be read.
 */
export async function* unsavedCopies(
  editor: CopiedEditor,
  fileName: string,
): AsyncGenerator<Result<UnsavedCopyFile, UnsavedCopyError>> {
  const document = Result.try(() => detachedDocument(editor)).unwrapOr(null);
  // Read now: what is typed while a file is built belongs to the next copy.
  const state = buildStateCopy(editor, document, fileName);
  if (document !== null) {
    const built = await buildDocx(document, fileName);
    if (Result.isOk(built) && built.value.size > 0) {
      const file = built.value;
      yield Result.ok({ format: "docx", file, download: file });
    }
  }
  yield state;
}

const documentOfLines = (lines: readonly string[]): Document => {
  const document = createEmptyDocument();
  document.package.document.content = lines.flatMap(
    (initialText) =>
      createEmptyDocument({ initialText }).package.document.content,
  );
  return document;
};

export type RestoredCopy = {
  file: File;
  /** What the file has of the document: all of it, or its words alone. */
  holds: "document" | "words";
};

/** A Word file from a kept state, with the formatting when that still works. */
export const docxFromEditorState = async (
  json: string,
  fileName: string,
): Promise<
  Result<RestoredCopy | { holds: "text"; file: File }, UnsavedCopyError>
> => {
  const parsed = Result.try({
    try: (): unknown => JSON.parse(json),
    catch: (cause) =>
      new UnsavedCopyError({ message: "The copy was not read", cause }),
  });
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }
  const state = parsed.value;
  if (!isRecord(state)) {
    return Result.err(
      new UnsavedCopyError({ message: "The copy holds no document" }),
    );
  }
  const document = decodeState(state["document"]);
  if (isDocument(document)) {
    const built = await buildDocx(document, fileName);
    if (Result.isOk(built) && built.value.size > 0) {
      return Result.ok({ file: built.value, holds: "document" });
    }
  }
  const lines =
    Array.isArray(state["lines"]) &&
    state["lines"].every((line) => typeof line === "string")
      ? state["lines"].map(String)
      : [];
  const { words: text } = readableWords(
    lines,
    isDocument(document) ? document : null,
  );
  const download = textDownload(text, fileName);
  if (!download) {
    return Result.err(
      new UnsavedCopyError({ message: "The copy holds no text" }),
    );
  }
  const words = await buildDocx(documentOfLines(text.split("\n")), fileName);
  if (Result.isOk(words) && words.value.size > 0) {
    return Result.ok({ file: words.value, holds: "words" });
  }
  return Result.ok({ file: download, holds: "text" });
};
