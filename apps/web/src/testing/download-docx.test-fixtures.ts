import { ZipArchive } from "@stll/docx-core/zip";

import { readWordDownload } from "@/lib/files/read-word-download";
import { registerDownloadVisit } from "@/lib/files/word-download";
import { observeDownloads } from "@/testing/browser-download.test-fixtures";

// The DOM runner has no web workers. Read the actual bytes using the worker's
// entry point. A file requiring confirmation must never count as a clean save.
export const observeDocumentDownloads = () => {
  const downloads = observeDownloads();
  const close = registerDownloadVisit(
    (question) => question?.answer(false),
    (_file, answer) => {
      answer(false);
      return () => undefined;
    },
    readWordDownload,
  );
  return {
    ...downloads,
    [Symbol.dispose]: () => {
      close();
      downloads[Symbol.dispose]();
    },
  };
};

export const downloadDocxFixture = async (initialText: string) => {
  const { markdownToStellaDocx } =
    await import("@stll/docx-authoring/markdown");
  return (await markdownToStellaDocx(initialText)).unwrap(
    "The document download fixture must render as DOCX",
  );
};

export const downloadedDocumentXml = async (blob: Blob) => {
  const zip = await ZipArchive.read(await blob.arrayBuffer());
  return await zip.entry("word/document.xml")?.text();
};
