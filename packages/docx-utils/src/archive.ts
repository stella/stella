/**
 * Bounded reads of OOXML archives (DOCX, XLSX, PPTX) for OOXML consumers.
 *
 * `ZipArchive.read` checks every size, name and record an archive declares
 * before anything inflates, and each entry inflates no further than its
 * declared size. The limits here are the shared owner's policy on top of that.
 */
import { Result, TaggedError } from "better-result";

import { ZipArchive, ZipError, type ZipErrorReason } from "@stll/docx-core/zip";

/** Maximum bytes any single archive entry may decompress to. */
export const DOCX_MAX_ENTRY_BYTES = 128 * 1024 * 1024;

/** Maximum cumulative uncompressed bytes the archive may yield. */
export const DOCX_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * Maximum number of entries an archive may declare. Real DOCX/XLSX
 * documents have well under 200; orders of magnitude above that
 * indicate a hostile archive.
 */
export const DOCX_MAX_ENTRIES = 4096;

/**
 * Inflated bytes allowed per compressed byte for a markup entry, and for the
 * archive as a whole, once either passes 4 MiB. Binary parts (an uncompressed
 * bitmap of one colour) can legitimately compress further; the byte limits
 * bound them.
 */
const MAX_MARKUP_COMPRESSION_RATIO = 200;
const COMPRESSION_RATIO_GRACE_BYTES = 4 * 1024 * 1024;
const MARKUP_EXTENSIONS: ReadonlySet<string> = new Set([
  "xml",
  "rels",
  "vml",
  "txt",
  "htm",
  "html",
]);

export class DocxArchiveError extends TaggedError("DocxArchiveError")<{
  message: string;
  reason:
    | "load-failed"
    | "too-many-entries"
    | "entry-too-large"
    | "total-too-large"
    | "compression-ratio-exceeded"
    | "invalid-entry-name";
  cause?: unknown;
}> {}

export type ArchiveOptions = {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
};

export type DocxArchive = {
  /** The archive. Entry reads stay within its declared sizes. */
  zip: ZipArchive;
  /**
   * Read an entry as UTF-8 text. Returns null if the entry is not in
   * the archive. Throws `DocxArchiveError` if the read would cross
   * the cumulative archive cap.
   */
  readEntryString: (path: string) => Promise<string | null>;
  /** As {@link readEntryString} but returns the raw bytes. */
  readEntryUint8: (path: string) => Promise<Uint8Array | null>;
};

const REASONS = {
  malformed: "load-failed",
  unsupported: "load-failed",
  "duplicate-entry": "load-failed",
  "corrupt-entry": "load-failed",
  "invalid-entry-name": "invalid-entry-name",
  "too-many-entries": "too-many-entries",
  "entry-too-large": "entry-too-large",
  "declared-size-exceeded": "entry-too-large",
  "total-too-large": "total-too-large",
  "compression-ratio": "compression-ratio-exceeded",
} as const satisfies Record<ZipErrorReason, DocxArchiveError["reason"]>;

const toArchiveError = (cause: unknown): DocxArchiveError =>
  cause instanceof DocxArchiveError
    ? cause
    : new DocxArchiveError({
        message:
          cause instanceof ZipError
            ? cause.message
            : "Failed to parse DOCX archive",
        reason:
          cause instanceof ZipError ? REASONS[cause.reason] : "load-failed",
        cause,
      });

const isMarkup = (path: string): boolean =>
  MARKUP_EXTENSIONS.has(path.slice(path.lastIndexOf(".") + 1).toLowerCase());

/** Load a bounded archive through the shared promise-based contract. */
export const loadDocx = async (
  buffer: ArrayBuffer | Uint8Array,
  options: ArchiveOptions = {},
): Promise<ZipArchive> => {
  const result = await loadDocxResult(buffer, options);
  return Result.isError(result)
    ? await Promise.reject(result.error)
    : result.value;
};

/**
 * Independent members can defer inflation and checksum validation until read.
 * Validate directory integrity before any read. Independent payload sizes
 * and ratios are checked at the only boundary allowed to inflate them.
 */
type EntryValidation = "on-open" | "on-read";
const loadDocxResult = async (
  buffer: ArrayBuffer | Uint8Array,
  options: ArchiveOptions = {},
  entryValidation: EntryValidation = "on-open",
): Promise<Result<ZipArchive, DocxArchiveError>> => {
  const maxTotalBytes = options.maxTotalBytes ?? DOCX_MAX_TOTAL_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DOCX_MAX_ENTRY_BYTES;
  const maxEntries = options.maxEntries ?? DOCX_MAX_ENTRIES;
  if (
    [maxEntries, maxEntryBytes, maxTotalBytes].some(
      (limit) => !Number.isSafeInteger(limit) || limit < 0,
    )
  ) {
    return Result.err(
      new DocxArchiveError({
        message: "DOCX archive contains invalid entry metadata",
        reason: "load-failed",
      }),
    );
  }
  if (buffer.byteLength > DOCX_MAX_TOTAL_BYTES) {
    return Result.err(
      new DocxArchiveError({
        message: "DOCX archive exceeds the input byte limit",
        reason: "total-too-large",
      }),
    );
  }
  const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : buffer;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Keep end-record interpretation unambiguous across archive consumers.
  const earliest = Math.max(0, bytes.length - 65_535 - 22);
  const trailer = bytes.subarray(earliest);
  const marker = trailer.findLastIndex(
    (byte, index) =>
      byte === 80 &&
      trailer[index + 1] === 75 &&
      trailer[index + 2] === 5 &&
      trailer[index + 3] === 6,
  );
  const end = earliest + marker;
  if (
    marker === -1 ||
    end > bytes.length - 22 ||
    end + 22 + view.getUint16(end + 20, true) !== bytes.length
  ) {
    return Result.err(
      new DocxArchiveError({
        message: "DOCX archive contains invalid entry metadata",
        reason: "load-failed",
      }),
    );
  }
  const loaded = await Result.tryPromise({
    try: async () => {
      const zip = await ZipArchive.read(buffer, {
        limits: {
          maxEntries,
          maxEntryBytes:
            entryValidation === "on-read"
              ? Number.MAX_SAFE_INTEGER
              : maxEntryBytes,
          maxTotalBytes:
            entryValidation === "on-read"
              ? Number.MAX_SAFE_INTEGER
              : maxTotalBytes,
          maxCompressionRatio: MAX_MARKUP_COMPRESSION_RATIO,
          compressionRatioGraceBytes:
            entryValidation === "on-read"
              ? Number.MAX_SAFE_INTEGER
              : COMPRESSION_RATIO_GRACE_BYTES,
        },
        isCompressionRatioExempt: (path) => !isMarkup(path),
      });
      if (entryValidation === "on-open") {
        for (const entry of zip.entries()) {
          // One entry in memory at a time.
          await entry.bytes();
        }
      }
      return zip;
    },
    catch: toArchiveError,
  });
  return loaded;
};

// The public entry API omits compressed lengths. A single-entry clone
// passes the original compressed span through unchanged, without inflating
// it. Revalidate its directory under the ratio policy before entry.bytes().
const validateMemberRatio = async (archive: ZipArchive, path: string) => {
  const isolated = archive.clone();
  for (const other of isolated.paths()) {
    if (other !== path) {
      isolated.delete(other);
    }
  }
  const checked = ZipArchive.readDirectory(await isolated.generate(), {
    limits: {
      maxEntries: 1,
      maxEntryBytes: DOCX_MAX_ENTRY_BYTES,
      maxTotalBytes: DOCX_MAX_TOTAL_BYTES,
      maxCompressionRatio: MAX_MARKUP_COMPRESSION_RATIO,
      compressionRatioGraceBytes: COMPRESSION_RATIO_GRACE_BYTES,
    },
  });
  if (checked.isErr()) {
    await Promise.reject(checked.error);
  }
};

const openIndependentArchive = async (
  buffer: ArrayBuffer | Uint8Array,
  options: ArchiveOptions,
) => {
  const result = await loadDocxResult(buffer, options, "on-read");
  return result.isErr() ? await Promise.reject(result.error) : result.value;
};

type ArchiveReader = Omit<DocxArchive, "zip"> & { paths: () => string[] };
type ArchiveOpenOptions = ArchiveOptions & {
  entryValidation?: EntryValidation;
};
function openArchive(
  buffer: ArrayBuffer | Uint8Array,
  options: ArchiveOptions & { entryValidation: "on-read" },
): Promise<ArchiveReader>;
function openArchive(
  buffer: ArrayBuffer | Uint8Array,
  options?: ArchiveOptions & { entryValidation?: "on-open" },
): Promise<DocxArchive>;
function openArchive(
  buffer: ArrayBuffer | Uint8Array,
  options?: ArchiveOpenOptions,
): Promise<DocxArchive | ArchiveReader>;
async function openArchive(
  buffer: ArrayBuffer | Uint8Array,
  options: ArchiveOpenOptions = {},
): Promise<DocxArchive | ArchiveReader> {
  const maxTotalBytes = options.maxTotalBytes ?? DOCX_MAX_TOTAL_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DOCX_MAX_ENTRY_BYTES;
  const independent = options.entryValidation === "on-read";
  const entryLimit = independent
    ? Math.min(maxEntryBytes, DOCX_MAX_ENTRY_BYTES)
    : maxEntryBytes;
  const totalLimit = independent
    ? Math.min(maxTotalBytes, DOCX_MAX_TOTAL_BYTES)
    : maxTotalBytes;
  const zip = independent
    ? await openIndependentArchive(buffer, options)
    : await loadDocx(buffer, options);
  let totalRead = 0;

  const readEntry = async (path: string): Promise<Uint8Array | null> => {
    const entry = zip.entry(path);
    if (!entry) {
      return null;
    }
    const reservedBytes = independent ? Math.max(1, entry.size) : entry.size;
    if (entry.size > entryLimit || totalRead + reservedBytes > totalLimit) {
      return await Promise.reject(
        new DocxArchiveError({
          message: "DOCX entry exceeds its decompression budget",
          reason:
            entry.size > entryLimit ? "entry-too-large" : "total-too-large",
        }),
      );
    }
    // Reserve before yielding. On-read validation can consume the entire
    // reservation before detecting a failed checksum, even for empty members.
    totalRead += reservedBytes;
    const bytes = await Result.tryPromise({
      try: async () => {
        if (independent && entry.size > COMPRESSION_RATIO_GRACE_BYTES) {
          await validateMemberRatio(zip, path);
        }
        return await entry.bytes();
      },
      catch: toArchiveError,
    });
    if (Result.isError(bytes)) {
      if (!independent) {
        totalRead -= reservedBytes;
      }
      return await Promise.reject(bytes.error);
    }
    return bytes.value;
  };

  const reader: ArchiveReader = {
    paths: () => zip.paths(),
    async readEntryString(path) {
      const bytes = await readEntry(path);
      return bytes === null
        ? null
        : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    },
    readEntryUint8: readEntry,
  };
  // The unvalidated directory must never escape the work counter.
  return independent ? reader : { zip, ...reader };
}

/**
 * Open a bounded archive and read entries through a running
 * total, so repeated reads stay within `maxTotalBytes` too.
 */
export const loadDocxArchive = openArchive;
