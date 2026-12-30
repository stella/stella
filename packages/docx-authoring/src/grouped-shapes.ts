import { Result } from "better-result";

import { scanStreamingXmlElements, type XmlElement } from "@stll/docx-core/xml";
import { OOXML_NS } from "@stll/docx-core/xml/namespaces";
import { readDocxZip } from "@stll/docx-core/zip";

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
  const groups: Picture[] = [];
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
        const next = { parts: 0, box: false };
        groups.push(next);
        pictures.set(element, next);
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
    },
    undefined,
    () => false,
  );
  return (
    scan.status === "scanned" &&
    !groups.some((picture) => picture.box && picture.parts > 1)
  );
};

// Remove this compatibility check with Folio 0.111.0.
export const canEditDocxShapes = async (
  bytes: Uint8Array | ArrayBuffer,
): Promise<boolean> => {
  const checked = await Result.tryPromise(async () => {
    const zip = await readDocxZip(bytes);
    const paths = zip.paths();
    if (!paths.includes("word/document.xml")) {
      return false;
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const path of paths) {
      if (!STORY.test(path)) {
        continue;
      }
      const part = await zip.entry(path)?.bytes();
      if (!part) {
        return false;
      }
      const xml = decoder.decode(part);
      if (xml.includes("\0") || !canEditStory(xml)) {
        return false;
      }
    }
    return true;
  });
  return checked.unwrapOr(false);
};
