import { Result } from "better-result";

import { RECOGNISED_DOCUMENT_FORMATS } from "@stll/api-contract/document-format";
import { UPLOAD_DOCUMENT_MAX_BYTES } from "@stll/api-contract/limits";
import { OCTET_STREAM_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive, ZipError } from "@stll/docx-core/zip";

import { ClientOperationError } from "@/lib/errors/client";

export const MAX_ROOM_BYTES = 256 * 1024 * 1024;
export const MAX_ROOM_ENTRIES = 10_000;

export const roomZipFailure = (error: unknown) => {
  if (ClientOperationError.is(error) && error.action === "room-size") {
    return "archiveLimit";
  }
  if (ZipError.is(error)) {
    if (error.reason === "entry-too-large") {
      return "fileLimit";
    }
    if (
      ["too-many-entries", "total-too-large", "compression-ratio"].includes(
        error.reason,
      )
    ) {
      return "archiveLimit";
    }
  }
  return "failed";
};

const parseZip = async (file: File) => {
  const mimeByExtension = new Map(
    RECOGNISED_DOCUMENT_FORMATS.flatMap((format) =>
      format.extensions.map((ext) => [ext, format.mimeTypes[0]] as const),
    ),
  );

  if (file.size > MAX_ROOM_BYTES) {
    return new ClientOperationError({
      action: "room-size",
      message: "Room archive is too large",
    });
  }
  const archive = await ZipArchive.read(await file.arrayBuffer(), {
    limits: {
      maxEntries: MAX_ROOM_ENTRIES,
      maxTotalBytes: MAX_ROOM_BYTES,
      maxEntryBytes: UPLOAD_DOCUMENT_MAX_BYTES,
    },
  });
  const files: { file: File; path: string }[] = [];
  for (const entry of archive.entries()) {
    const path = entry.path;
    if (path.endsWith("/") || path.startsWith("__MACOSX/")) {
      continue;
    }
    const name = path.split("/").at(-1);
    if (name === ".DS_Store" || name === "Thumbs.db") {
      continue;
    }
    if (
      !name ||
      path.includes("\\") ||
      path
        .split("/")
        .some((part) => !part.trim() || part === "." || part === "..")
    ) {
      return new ClientOperationError({
        action: "read-room",
        message: "Invalid room path",
      });
    }
    const type =
      mimeByExtension.get(name.slice(name.lastIndexOf(".")).toLowerCase()) ??
      OCTET_STREAM_MIME_TYPE;
    files.push({
      path,
      file: new File([await entry.arrayBuffer()], name, {
        type,
        lastModified: entry.modified.getTime(),
      }),
    });
  }
  if (!files.length) {
    return new ClientOperationError({
      action: "read-room",
      message: "No room documents",
    });
  }
  return files;
};

export const readRoomZip = async (file: File) => {
  const zip = await Result.tryPromise(async () => await parseZip(file));
  if (zip.isErr()) {
    return Result.err(zip.error.cause);
  }
  return ClientOperationError.is(zip.value)
    ? Result.err(zip.value)
    : Result.ok(zip.value);
};
