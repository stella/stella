/**
 * The footnotes and endnotes of two versions of a document. The text reader
 * gives the body, headers and footers only, so notes take a full parse, which
 * is spent only where the parts that hold them differ.
 */

import { Result } from "better-result";

import {
  getEndnoteText,
  getFootnoteText,
} from "@stll/folio-core/docx/storyPlainText";

import { captureError } from "@/api/lib/analytics/capture";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { parseScannedDocxReadOnly } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readZipIndex } from "@/api/lib/file-scan/zip";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { NOTE_SOURCE } from "@/api/lib/version-changes";

const NOTE_PARTS = ["word/footnotes.xml", "word/endnotes.xml"] as const;

/** The stored bytes of the parts that hold notes, or null where the index of
 *  the file does not say. */
const notePartsOf = (file: ScannedFile | null): Buffer[] | null => {
  if (file === null) {
    return [];
  }
  const index = readZipIndex(new Uint8Array(file.bytes));
  return index.type === "malformed"
    ? null
    : NOTE_PARTS.flatMap((name) =>
        index.entries
          .filter(
            (entry) => entry.name.toString("utf-8").toLowerCase() === name,
          )
          .map(({ data, method }) =>
            Buffer.concat([Buffer.from(`${name}:${method}:`), data]),
          ),
      );
};

const hasSameParts = (was: Buffer[] | null, is: Buffer[] | null) =>
  was !== null &&
  is !== null &&
  was.length === is.length &&
  was.every((part, at) => is[at]?.equals(part) === true);

type NoteParagraph = { text: string; source: typeof NOTE_SOURCE };

const readNotes = async (
  file: ScannedFile | null,
  signal: AbortSignal,
): Promise<NoteParagraph[]> => {
  if (file === null || notePartsOf(file)?.length === 0) {
    return [];
  }
  const { package: parsed } = await parseScannedDocxReadOnly(
    file,
    undefined,
    "interactive",
    signal,
  );
  const isText = ({ noteType }: { noteType?: string | undefined }) =>
    noteType === undefined || noteType === "normal";
  return [
    ...(parsed.footnotes ?? []).filter(isText).map(getFootnoteText),
    ...(parsed.endnotes ?? []).filter(isText).map(getEndnoteText),
  ].flatMap((note) =>
    note.split("\n").map((text) => ({ text, source: NOTE_SOURCE })),
  );
};

type VersionNotes =
  | { status: "read"; previous: NoteParagraph[]; next: NoteParagraph[] }
  /** They differ, but one version's could not be read. */
  | { status: "unread" };

/**
 * Reads the notes of both versions, or nothing where they are the same bytes.
 * A file the full parser cannot read still says that its notes differ; a lack
 * of time or room is the caller's to answer.
 */
export const readVersionNotes = async ({
  previous,
  next,
  signal,
}: {
  /** Null for the first version of a document. */
  previous: ScannedFile | null;
  next: ScannedFile;
  signal: AbortSignal;
}): Promise<Result<VersionNotes, unknown>> => {
  if (hasSameParts(notePartsOf(previous), notePartsOf(next))) {
    return Result.ok({ status: "read", previous: [], next: [] });
  }
  const read = await Result.tryPromise({
    try: async () => ({
      status: "read" as const,
      previous: await readNotes(previous, signal),
      next: await readNotes(next, signal),
    }),
    catch: (cause) => cause,
  });
  if (
    Result.isOk(read) ||
    signal.aborted ||
    // No room for it now: the same request may read them in a moment.
    docxParserRefusalHandlerError(read.error)?.status === 503
  ) {
    return read;
  }
  captureError(
    read.error,
    handlerErrorContext("entities.readVersionNotes.result_error"),
  );
  return Result.ok({ status: "unread" });
};
