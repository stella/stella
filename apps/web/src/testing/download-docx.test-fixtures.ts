import { ZipArchive } from "@stll/docx-core/zip";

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
