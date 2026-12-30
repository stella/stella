import { Result } from "better-result";

import { scanStreamingXmlElements, type XmlElement } from "@stll/docx-core/xml";

import { loadDocxArchive } from "./archive.ts";
import { OOXML_NS } from "./namespaces.ts";

const DRAWINGS = new Set([
  "arc",
  "curve",
  "image",
  "line",
  "oval",
  "polyline",
  "rect",
  "roundrect",
  "shape",
]);
const STORY =
  /^word\/(?:document|header[^/]*|footer[^/]*|footnotes|endnotes|comments)\.xml$/iu;

type Picture = { parts: number; box: boolean };

const canEditStory = (xml: string): boolean => {
  if (!xml.includes("txbxContent")) {
    return true;
  }
  const pictures = new WeakMap<XmlElement, Picture>();
  const fallback = new WeakSet<XmlElement>();
  let editable = true;
  const scan = scanStreamingXmlElements(
    xml,
    ({ element, parent }) => {
      const ns = element.namespaceUri;
      const name = element.name?.split(":").at(-1) ?? "";
      if (
        (ns === OOXML_NS.mc && name === "Fallback") ||
        (parent && fallback.has(parent))
      ) {
        fallback.add(element);
        return;
      }
      if (ns === OOXML_NS.w && name === "pict") {
        pictures.set(element, { parts: 0, box: false });
        return;
      }
      const picture = parent && pictures.get(parent);
      if (!picture) {
        return;
      }
      pictures.set(element, picture);
      if (ns === OOXML_NS.v && DRAWINGS.has(name)) {
        picture.parts++;
      }
      if (ns === OOXML_NS.w && name === "txbxContent") {
        picture.box = true;
      }
      if (picture.box && picture.parts > 1) {
        editable = false;
      }
    },
    undefined,
    () => false,
  );
  return editable && scan.status === "scanned";
};

// Remove this compatibility check with Folio 0.111.0.
export const canEditDocxShapes = async (
  bytes: Uint8Array | ArrayBuffer,
): Promise<boolean> => {
  const checked = await Result.tryPromise(async () => {
    const deadline = performance.now() + 2000;
    const zip = await loadDocxArchive(bytes, {
      entryValidation: "on-read",
      maxTotalBytes: 64 * 1024 * 1024,
    });
    const paths = zip.paths();
    if (!paths.includes("word/document.xml")) {
      return false;
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const path of paths) {
      if (!STORY.test(path)) {
        continue;
      }
      if (performance.now() > deadline) {
        return false;
      }
      const part = await zip.readEntryUint8(path);
      if (!part) {
        return false;
      }
      const xml = decoder.decode(part);
      if (xml.includes("\0") || !canEditStory(xml)) {
        return false;
      }
    }
    return performance.now() <= deadline;
  });
  return checked.unwrapOr(false);
};
