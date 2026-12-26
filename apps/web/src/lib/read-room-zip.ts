import { RECOGNISED_DOCUMENT_FORMATS } from "@stll/api-contract/document-format";
import { UPLOAD_DOCUMENT_MAX_BYTES } from "@stll/api-contract/limits";
import { ZipArchive } from "@stll/docx-core/zip";

import { ClientOperationError } from "@/lib/errors/client";

const mimeByExtension = new Map(
  RECOGNISED_DOCUMENT_FORMATS.flatMap((format) =>
    format.extensions.map((ext) => [ext, format.mimeTypes[0]] as const),
  ),
);
const MAX_ROOM_BYTES = 256 * 1024 * 1024;

export const readRoomZip = async (file: File) => {
  if (file.size > MAX_ROOM_BYTES) {
    throw new ClientOperationError({
      action: "read-room",
      message: "Room archive is too large",
    });
  }
  const archive = await ZipArchive.read(await file.arrayBuffer(), {
    limits: {
      maxEntries: 10_000,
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
      throw new ClientOperationError({
        action: "read-room",
        message: "Invalid room path",
      });
    }
    const type =
      mimeByExtension.get(name.slice(name.lastIndexOf(".")).toLowerCase()) ??
      "application/octet-stream";
    files.push({
      path,
      file: new File([await entry.arrayBuffer()], name, {
        type,
        lastModified: entry.modified.getTime(),
      }),
    });
  }
  if (!files.length) {
    throw new ClientOperationError({
      action: "read-room",
      message: "No room documents",
    });
  }
  return files;
};
