import { useState } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { getDocumentAsync } from "expo-document-picker";
import { File } from "expo-file-system";
import { Image } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { epochMilliseconds } from "@/connection/clock";
import { fetchWithTimeout } from "@/connection/http";
import {
  buildPdf,
  capturePhoto,
  discardScans,
  scanPages,
} from "@/native/document-scanner";
import {
  admitPickedFiles,
  CHAT_FILE_PICKER_TYPES,
  readAttachment,
  readBoundedDataUrl,
} from "@/state/chat-attachments";
import type {
  AttachmentRefusal,
  ChatAttachment,
  DataUrlReadOutcome,
  PickedFile,
} from "@/state/chat-attachments";
import {
  type ComposerDrafts,
  createComposerDrafts,
} from "@/state/composer-drafts";
import { pdfName } from "@/state/scan-pages";

/** What the composer says about the files when something went wrong. */
export type AttachmentNotice =
  | AttachmentRefusal
  | "read-failed"
  | "pick-failed"
  | "scan-failed"
  | "pdf-failed"
  | "share-failed";

/** Reading a file the picker copied must not leave the chip spinning. */
const READ_TIMEOUT_MS = 60_000;

/**
 * The files in the composer and the ways to add them: the system document
 * picker, or the document camera, whose pages go in as one PDF. Each file is
 * read into the data URL the message sends it as as soon as it is added, so
 * the send waits only on the network. What went wrong is kept as `notice`
 * until the next change.
 */
export const useChatAttachments = (drafts: ComposerDrafts) => {
  const scanT = useTranslations("scan");
  const format = useFormatter();
  const [notice, setNotice] = useState<AttachmentNotice | undefined>(undefined);
  const add = async (picked: readonly PickedFile[], target = drafts) => {
    // Picking and reading finish after renders the closure has not seen.
    const latest = () => target.read().active.attachments;
    const update = target.setFiles;

    const read = async (attachment: ChatAttachment) => {
      const result = await readDataUrl(attachment.uri);
      if (!latest().some(({ id }) => id === attachment.id)) {
        // Removed while it was being read.
        return;
      }
      if (result.status === "too-large") {
        update(latest().filter(({ id }) => id !== attachment.id));
        setNotice("too-large");
        return;
      }
      const outcome = readAttachment(
        attachment,
        result.status === "ok" ? result.dataUrl : undefined,
      );
      if (typeof outcome === "string") {
        update(latest().filter(({ id }) => id !== attachment.id));
        setNotice(outcome);
        return;
      }
      if (
        outcome.state.status === "ready" &&
        outcome.mimeType.startsWith("image/") &&
        !(await isDecodableImage(outcome.state.dataUrl))
      ) {
        update(latest().filter(({ id }) => id !== attachment.id));
        setNotice("unsupported");
        return;
      }
      update(
        latest().map((shown) => (shown.id === outcome.id ? outcome : shown)),
      );
      if (outcome.state.status === "failed") {
        setNotice("read-failed");
      }
    };

    const { added, refused } = admitPickedFiles({
      current: latest(),
      fileSize: fileSizeOnDisk,
      newId: randomUUID,
      picked,
    });
    setNotice(refused);
    update([...latest(), ...added]);
    await Promise.all(added.map(read));
  };

  const pickDocument = () => {
    void drafts.importFiles(async () => {
      const picked = await Result.tryPromise(
        async () =>
          await getDocumentAsync({
            type: [...CHAT_FILE_PICKER_TYPES],
            copyToCacheDirectory: true,
            multiple: true,
          }),
      );
      if (Result.isError(picked)) {
        setNotice("pick-failed");
        return;
      }
      if (picked.value.canceled) {
        return;
      }
      await add(picked.value.assets);
    });
  };

  const scanDocument = () => {
    void drafts.importFiles(async () => {
      // The scan's pages and PDF go into a folder of their own, removed once
      // the PDF is read into the message.
      const review = randomUUID();
      const scanned = await scanPages(review);
      if (Result.isError(scanned)) {
        setNotice("scan-failed");
        return;
      }
      if (scanned.value === null) {
        return;
      }
      const name = pdfName(
        scanT("defaultName", {
          day: format.dateTime(epochMilliseconds(), {
            day: "numeric",
            month: "short",
            year: "numeric",
          }),
        }),
        scanT("title"),
      );
      const built = await buildPdf(
        review,
        name,
        scanned.value.map(({ uri }) => ({ uri, rotation: 0 })),
      );
      if (Result.isError(built)) {
        discardScans(review);
        setNotice("pdf-failed");
        return;
      }
      await add([
        {
          uri: built.value.uri,
          name,
          mimeType: "application/pdf",
          size: built.value.size,
        },
      ]);
      discardScans(review);
    });
  };

  const takePhoto = () => {
    void drafts.importFiles(async () => {
      const review = randomUUID();
      const captured = await capturePhoto(review);
      if (Result.isError(captured)) {
        discardScans(review);
        setNotice("scan-failed");
        return;
      }
      if (captured.value === null) {
        discardScans(review);
        return;
      }
      const name = `photo-${epochMilliseconds()}.jpg`;
      await add([
        {
          uri: captured.value.uri,
          name,
          mimeType: "image/jpeg",
          size: captured.value.size,
        },
      ]);
      discardScans(review);
    });
  };

  return {
    notice,
    pickDocument,
    scanDocument,
    takePhoto,
    /** Keep an incoming share independent of edits made while its files load. */
    readShared: async (picked: readonly PickedFile[]) => {
      const incoming = createComposerDrafts();
      await add(picked, incoming);
      return incoming.read().active.attachments;
    },
    /** A share that could not be read. */
    shareFailed: () => {
      setNotice("share-failed");
    },
    remove: (id: string) => {
      setNotice(undefined);
      drafts.setFiles(
        drafts
          .read()
          .active.attachments.filter((attachment) => attachment.id !== id),
      );
    },
    clearNotice: () => {
      setNotice(undefined);
    },
  };
};

function fileSizeOnDisk(uri: string): number | undefined {
  const checked = Result.try(() => {
    const file = new File(uri);
    return file.exists && typeof file.size === "number" ? file.size : undefined;
  });
  return Result.isOk(checked) ? checked.value : undefined;
}

/**
 * A file on the phone as a data URL, or a refusal/failure when it is over the
 * size limit or could not be read. The platform reader names whatever type the
 * file system guessed; `readAttachment` puts the chat type in its place.
 */
async function readDataUrl(uri: string): Promise<DataUrlReadOutcome> {
  return await readBoundedDataUrl(uri, {
    fileSize: fileSizeOnDisk,
    fetchUri: async (target) =>
      await fetchWithTimeout(fetch, target, {}, READ_TIMEOUT_MS),
    readBlob: async (blob) =>
      await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener("error", () => {
          reject(reader.error ?? new Error("The file could not be read"));
        });
        reader.addEventListener("load", () => {
          if (typeof reader.result === "string") {
            resolve(reader.result);
          } else {
            reject(new Error("The file reader returned no text"));
          }
        });
        reader.readAsDataURL(blob);
      }),
  });
}

const IMAGE_DECODE_TIMEOUT_MS = 5000;

/**
 * Verifies an image data URL decodes to non-zero dimensions so truncated
 * images whose header still parses are rejected before attaching.
 */
async function isDecodableImage(dataUrl: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      done(true);
    }, IMAGE_DECODE_TIMEOUT_MS);
    Image.getSize(
      dataUrl,
      (width, height) => {
        done(width > 0 && height > 0);
      },
      () => {
        done(false);
      },
    );
  });
}
