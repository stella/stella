import { Result } from "better-result";

import { chatFileMimeType } from "@stll/api-contract/chat-file-types";
import {
  UPLOAD_DOCUMENT_MAX_BYTES,
  UPLOAD_FILE_MIN_BYTES,
} from "@stll/api-contract/limits";
import { OCTET_STREAM_MIME_TYPE } from "@stll/api-contract/mime-types";

import { buildDeliveryTree } from "./delivery-upload";

// Poczta Polska UA API, message-archive-file. The message PDF identifies
// one export. Attachments keep arbitrary names, including non-Latin ones.
const MESSAGE = /^(PPSA-E-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.pdf$/iu;
const MB = 1024 * 1024;
const MAX_BYTES = Math.min(64 * MB, UPLOAD_DOCUMENT_MAX_BYTES);
export const DELIVERY_ARCHIVE_LIMITS = {
  size: MAX_BYTES / MB,
  entries: 128,
} as const;

export const readDeliveryArchive = async (archive: File) => {
  if (archive.size > MAX_BYTES || !/\.zip$/iu.test(archive.name)) {
    return { status: "invalid" } as const;
  }
  const read = await Result.tryPromise(async () => {
    const { loadDocx } = await import("@stll/docx-utils");
    const zip = await loadDocx(await archive.arrayBuffer(), {
      maxEntries: DELIVERY_ARCHIVE_LIMITS.entries,
      maxEntryBytes: MAX_BYTES,
      maxTotalBytes: MAX_BYTES,
    });
    const files = [archive];
    const names = new Set([archive.name.toLowerCase()]);
    let messageId: string | undefined;
    for (const entry of zip.entries()) {
      if (entry.path.endsWith("/")) {
        continue;
      }
      // Never pass archive paths into a matter hierarchy. Refuse collisions
      // rather than silently dropping a document from a flattened export.
      const name = entry.path.split("/").at(-1);
      if (
        !name ||
        /[\\\p{Cc}\p{Cf}]/u.test(name) ||
        name === "." ||
        name === ".." ||
        names.has(name.toLowerCase()) ||
        entry.size < UPLOAD_FILE_MIN_BYTES
      ) {
        return null;
      }
      names.add(name.toLowerCase());
      const id = name.match(MESSAGE)?.[1];
      if (id) {
        if (messageId) {
          return null;
        }
        messageId = id;
      }
      files.push(
        new File([new Uint8Array(await entry.bytes())], name, {
          type: chatFileMimeType(name, null) ?? OCTET_STREAM_MIME_TYPE,
        }),
      );
    }
    return messageId
      ? buildDeliveryTree(`e-Doręczenia · ${messageId}`, files)
      : null;
  });
  return read.isErr() || !read.value
    ? ({ status: "invalid" } as const)
    : ({ status: "ready", tree: read.value } as const);
};
