import * as v from "valibot";

/** A stored filename keeps at most this many UTF-16 code units, including its suffix. */
export const MAX_FILENAME_LENGTH = 255;

/**
 * Branded type for filenames that have been sanitized.
 *
 * All code that stores a filename (JSONB `content.fileName`,
 * `desktopEditSessions.fileName`, `templates.fileName`, etc.)
 * must accept `SanitizedFileName`. The only way to obtain one
 * is via `sanitizeFilename()`, so the type system enforces that
 * every write path passes through sanitization.
 */
const sanitizedFileNameSchema = v.pipe(
  v.string(),
  v.brand("SanitizedFileName"),
);

export type SanitizedFileName = v.InferOutput<typeof sanitizedFileNameSchema>;

/**
 * Strip characters that could inject into Content-Disposition
 * or cause path-traversal issues on downstream systems.
 */
const UNSAFE_CHARS_RE = /["/\\<>\r\n\0|*?:]/gu;
const PATH_TRAVERSAL_RE = /\.\./gu;

/**
 * Every format character (`Cf`) except ZWNJ and ZWJ: those two select letter
 * forms in Persian and Indic scripts and join emoji sequences, so removing
 * them changes what a name says, and neither can reorder text.
 */
const INVISIBLE_FORMATTING_RE = /(?![\u200C\u200D])\p{Cf}/gu;

/** Removes the characters a stored name or a download name must not carry. */
export const stripInvisibleFormatting = (text: string): string =>
  text.replaceAll(INVISIBLE_FORMATTING_RE, "");

const truncateUnicode = (value: string, maxLength: number): string => {
  const characters: string[] = [];
  let length = 0;
  for (const character of value) {
    if (length + character.length > maxLength) {
      break;
    }
    characters.push(character);
    length += character.length;
  }
  return characters.join("");
};

const stripLeadingAndTrailingDots = (name: string): string => {
  let start = 0;
  let end = name.length;

  while (name[start] === ".") {
    start += 1;
  }
  while (end > start && name[end - 1] === ".") {
    end -= 1;
  }

  const leadingReplacement = start > 0 ? "_" : "";
  const trailingReplacement = end < name.length ? "_" : "";
  return `${leadingReplacement}${name.slice(start, end)}${trailingReplacement}`;
};

export const trimEndDotsAndSpaces = (text: string): string => {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "." || text[end - 1]?.trim() === "")) {
    end -= 1;
  }
  return text.slice(0, end);
};

/**
 * A file name's extension is a last dot followed by 1 to 32 letters or
 * digits, at least one of them a letter: "2" in "Dodatek 1.2" is none.
 */
const FILE_EXTENSION_RE = /\.(?=\p{N}*\p{L})[\p{L}\p{N}]{1,32}$/u;

const replaceUnsafeText = (text: string): string =>
  stripLeadingAndTrailingDots(
    text.replace(UNSAFE_CHARS_RE, "_").replace(PATH_TRAVERSAL_RE, "__"),
  );

/**
 * The name a file is stored or downloaded under. Its extension stays whole:
 * only what precedes it is shortened to the limit, and dots and spaces right
 * before it go ("Alfa s.r.o..docx" is "Alfa s.r.o.docx").
 */
export const sanitizeFilename = (name: string): SanitizedFileName => {
  // Format characters go first: one hidden between two dots would otherwise
  // survive the traversal check and leave `..` behind.
  const visible = stripInvisibleFormatting(name.toWellFormed());
  const extension = FILE_EXTENSION_RE.exec(visible)?.[0] ?? "";
  if (extension !== "") {
    const stem = visible.slice(0, -extension.length);
    const base = trimEndDotsAndSpaces(
      replaceUnsafeText(trimEndDotsAndSpaces(stem) || stem),
    );
    // ".docx" alone is a name without an extension; " . .docx" has one.
    if (stem !== "") {
      const shortened = trimEndDotsAndSpaces(
        truncateUnicode(base, MAX_FILENAME_LENGTH - extension.length),
      );
      return v.parse(
        sanitizedFileNameSchema,
        `${shortened || "file"}${extension}`,
      );
    }
  }

  const sanitized = replaceUnsafeText(visible);
  // A cut can end the name in a dot, or in what now reads as an extension.
  return sanitized.length > MAX_FILENAME_LENGTH
    ? sanitizeFilename(truncateUnicode(sanitized, MAX_FILENAME_LENGTH))
    : v.parse(sanitizedFileNameSchema, sanitized || "file");
};

/**
 * Sanitize a filename while preserving its extension. The base name is
 * truncated, not the extension, when the total exceeds the filename limit.
 */
export const sanitizeFilenamePreservingExtension = (
  name: string,
): SanitizedFileName => {
  const wellFormedName = stripInvisibleFormatting(name.toWellFormed());
  const lastDot = wellFormedName.lastIndexOf(".");
  if (
    lastDot === -1 ||
    (lastDot > 0 && FILE_EXTENSION_RE.test(wellFormedName))
  ) {
    return sanitizeFilename(wellFormedName);
  }

  const extension = wellFormedName.slice(lastDot);
  // The base is no file name: ".b" in "A .b.1" is not an extension.
  const sanitizedBase =
    replaceUnsafeText(wellFormedName.slice(0, lastDot)) || "file";
  const maxBaseLength = MAX_FILENAME_LENGTH - extension.length;

  if (maxBaseLength <= 0) {
    return sanitizeFilename(wellFormedName);
  }

  // A cut right after a dot would leave two, which read as path traversal.
  return sanitizeFilename(
    truncateUnicode(sanitizedBase, maxBaseLength).replace(/\.$/u, "") +
      extension,
  );
};

type FileNameWithExtensionOptions = {
  /** What the file is called, as a person wrote it: "Alfa s.r.o.". */
  name: string;
  /** The format's own ending, never one read from a file name. */
  extension: `.${string}`;
};

/**
 * The name of a file made here: a name and its format's extension. Dots and
 * spaces that end the name go, only the name is shortened to the limit, and
 * the extension always stays whole.
 */
export const fileNameWithExtension = ({
  name,
  extension,
}: FileNameWithExtensionOptions): SanitizedFileName => {
  // The name is no file name: ".b" in "A .b" is not an extension.
  const base =
    replaceUnsafeText(
      trimEndDotsAndSpaces(
        stripInvisibleFormatting(name.toWellFormed()),
      ).trimStart(),
    ) || "file";
  const shortened = truncateUnicode(
    base,
    MAX_FILENAME_LENGTH - extension.length,
  );
  return sanitizeFilename(`${trimEndDotsAndSpaces(shortened)}${extension}`);
};

/** Matches a trailing `.docx` extension (case-insensitive). */
export const DOCX_EXT_RE = /\.docx$/iu;

/** The file name of a Word document made here, with or without its extension. */
export const docxFileName = (name: string): SanitizedFileName => {
  const visible = stripInvisibleFormatting(name).trim();
  return DOCX_EXT_RE.test(visible)
    ? sanitizeFilenamePreservingExtension(visible)
    : fileNameWithExtension({ name: visible, extension: ".docx" });
};
