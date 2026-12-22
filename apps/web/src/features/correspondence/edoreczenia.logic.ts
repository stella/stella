import { Result } from "better-result";

import { chatFileMimeType } from "@stll/api-contract/chat-file-types";
import {
  DEFAULT_VARCHAR_MAX_LENGTH,
  UPLOAD_FILE_MIN_BYTES,
} from "@stll/api-contract/limits";
import { OCTET_STREAM_MIME_TYPE } from "@stll/api-contract/mime-types";
import { loadDocx } from "@stll/docx-utils";

import {
  buildDeliveryTree,
  DELIVERY_ARCHIVE_LIMITS,
  DELIVERY_ARCHIVE_MAX_BYTES,
  E_DELIVERY_NAME,
} from "./delivery-upload";

// Poczta Polska UA API, message-archive-file. The message PDF identifies
// one export. Attachments keep arbitrary names, including non-Latin ones.
const MESSAGE = /^(PPSA-E-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.pdf$/iu;

export const readDeliveryArchive = async (archive: File) => {
  if (
    archive.size > DELIVERY_ARCHIVE_MAX_BYTES ||
    !/\.zip$/iu.test(archive.name)
  ) {
    return { status: "invalid" } as const;
  }
  const read = await Result.tryPromise(async () => {
    const zip = await loadDocx(await archive.arrayBuffer(), {
      maxEntries: DELIVERY_ARCHIVE_LIMITS.entries,
      maxEntryBytes: DELIVERY_ARCHIVE_MAX_BYTES,
      maxTotalBytes: DELIVERY_ARCHIVE_MAX_BYTES,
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
        name.length > DEFAULT_VARCHAR_MAX_LENGTH ||
        /[\\\p{Cc}\p{Cf}]/u.test(name) ||
        name === "." ||
        name === ".." ||
        names.has(name.toLowerCase()) ||
        entry.size < UPLOAD_FILE_MIN_BYTES
      ) {
        return null;
      }
      names.add(name.toLowerCase());
      const id = MESSAGE.exec(name)?.[1];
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
      ? buildDeliveryTree(`${E_DELIVERY_NAME} · ${messageId}`, files)
      : null;
  });
  return read.isErr() || !read.value
    ? ({ status: "invalid" } as const)
    : ({ status: "ready", tree: read.value } as const);
};
