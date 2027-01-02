/**
 * The footnotes and endnotes of two versions of a document. The text reader
 * gives the body, headers and footers only, so notes take a full parse, which
 * is spared only where both files hold the same note parts.
 */

import { Result } from "better-result";

import type { ZipArchive } from "@stll/docx-core/zip";
import { readDocxZip } from "@stll/docx-core/zip";
import {
  getEndnoteText,
  getFootnoteText,
} from "@stll/folio-core/docx/storyPlainText";

import { NOTE_SOURCE } from "@/api/lib/entity-versions/version-changes";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { parseScannedDocxReadOnly } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const VERSION_NOTES_SINK = failureSink({
  event: "entities.version_notes_unread",
  expected: [],
});

const PACKAGE_RELATIONSHIPS = "_rels/.rels";
const DOCUMENT_RELATIONSHIPS = "word/_rels/document.xml.rels";
const NOTE_PARTS = ["word/footnotes.xml", "word/endnotes.xml"] as const;
const STANDARD_PATH =
  /^word\/(?:_rels\/document\.xml\.rels|(?:foot|end)notes\.xml)$/iu;
const MAIN_DOCUMENT = /\bType\s*=\s*["'][^"']*\/officeDocument["']/u;
const MAIN_DOCUMENT_TARGET = /\bTarget\s*=\s*["']\/?word\/document\.xml["']/u;
const NOTES = /footnotes|endnotes/iu;
const NOTES_TARGET =
  /\bTarget\s*=\s*["'](?:\/word\/)?(?:foot|end)notes\.xml["']/u;

/** Each element of a relationships part, or null where it is not plainly
 *  one: an entity or another encoding can hide a name. */
const relationshipsIn = async (
  zip: ZipArchive,
  path: string,
): Promise<string[] | null> => {
  const xml = await zip.entry(path)?.text();
  return xml === undefined || !xml.includes("Relationships") || /&#/u.test(xml)
    ? null
    : xml.split("<");
};

type NoteParts =
  /** Under the names every Word file gives them; null where it has none. */
  | { type: "standard"; parts: (Uint8Array | null)[] }
  /** Somewhere else, or nowhere: only the parser can tell. */
  | { type: "unknown" }
  /** A relationship names notes that are somewhere else. */
  | { type: "elsewhere" };

const UNKNOWN_PARTS: NoteParts = { type: "unknown" };

const standardNoteParts = async (file: ScannedFile): Promise<NoteParts> => {
  const zip = await readDocxZip(new Uint8Array(file.bytes));
  const inPackage = await relationshipsIn(zip, PACKAGE_RELATIONSHIPS);
  const main = inPackage?.filter((element) => MAIN_DOCUMENT.test(element));
  const isMainStandard =
    main?.length === 1 &&
    main.every((element) => MAIN_DOCUMENT_TARGET.test(element));
  // The parser finds a part whatever its capitals.
  const hasOtherCase = zip
    .paths()
    .some((path) => STANDARD_PATH.test(path) && path !== path.toLowerCase());
  if (!isMainStandard || hasOtherCase) {
    return UNKNOWN_PARTS;
  }
  // Without relationships of its own the document names no notes.
  if (zip.has(DOCUMENT_RELATIONSHIPS)) {
    const inDocument = await relationshipsIn(zip, DOCUMENT_RELATIONSHIPS);
    const isStandard = inDocument?.every(
      (element) => !NOTES.test(element) || NOTES_TARGET.test(element),
    );
    if (isStandard !== true) {
      return { type: "elsewhere" };
    }
  }
  return {
    type: "standard",
    parts: await Promise.all(
      NOTE_PARTS.map(async (name) => (await zip.entry(name)?.bytes()) ?? null),
    ),
  };
};

const notePartsOf = async (file: ScannedFile | null): Promise<NoteParts> =>
  file === null
    ? { type: "standard", parts: NOTE_PARTS.map(() => null) }
    : (
        await Result.tryPromise(async () => await standardNoteParts(file))
      ).unwrapOr(UNKNOWN_PARTS);

const hasNone = (notes: NoteParts) =>
  notes.type === "standard" && notes.parts.every((part) => part === null);

const hasSameParts = (was: NoteParts, is: NoteParts) =>
  was.type === "standard" &&
  is.type === "standard" &&
  was.parts.every((part, at) => {
    const other = is.parts[at] ?? null;
    return part === null || other === null
      ? part === other
      : Buffer.from(part).equals(other);
  });

type NoteParagraph = { text: string; source: typeof NOTE_SOURCE };

const readNotes = async (
  file: ScannedFile | null,
  parts: NoteParts,
  signal: AbortSignal,
): Promise<NoteParagraph[]> => {
  if (file === null || hasNone(parts)) {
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
    parsed.footnotes?.filter(isText).map(getFootnoteText),
    parsed.endnotes?.filter(isText).map(getEndnoteText),
  ]
    .flat()
    .filter((note) => note !== undefined)
    .flatMap((note) =>
      note.split("\n").map((text) => ({ text, source: NOTE_SOURCE })),
    );
};

export type VersionNotes =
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
  const [was, is] = await Promise.all([
    notePartsOf(previous),
    notePartsOf(next),
  ]);
  if (hasSameParts(was, is)) {
    return Result.ok({ status: "read", previous: [], next: [] });
  }
  const read = await Result.tryPromise({
    try: async () => ({
      status: "read" as const,
      previous: await readNotes(previous, was, signal),
      next: await readNotes(next, is, signal),
    }),
    catch: (cause) => cause,
  });
  if (Result.isOk(read)) {
    const { previous: before, next: after } = read.value;
    const isMissed =
      (was.type === "elsewhere" && before.length === 0) ||
      (is.type === "elsewhere" && after.length === 0);
    return isMissed ? Result.ok({ status: "unread" }) : read;
  }
  if (
    signal.aborted ||
    // No room for it now: the same request may read them in a moment.
    docxParserRefusalHandlerError(read.error)?.status === 503
  ) {
    return read;
  }
  observeFailure(read.error, { sink: VERSION_NOTES_SINK });
  return Result.ok({ status: "unread" });
};
