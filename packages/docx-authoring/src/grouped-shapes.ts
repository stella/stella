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

// OPC overrides name individual parts and take precedence over extension defaults.
const xmlParts = (manifest: string) => {
  const defaults = new Map<string, boolean>();
  const overrides = new Map<string, boolean>();
  const scan = scanStreamingXmlElements(
    manifest,
    ({ element }) => {
      if (element.namespaceUri !== OOXML_NS.ct) {
        return;
      }
      const name = element.name?.split(":").at(-1);
      const { ContentType, Extension, PartName } = element.attributes ?? {};
      if (typeof ContentType !== "string") {
        return;
      }
      const xml = ContentType.trim().toLowerCase().endsWith("xml");
      if (name === "Default" && typeof Extension === "string") {
        defaults.set(Extension.toLowerCase(), xml);
      } else if (name === "Override" && typeof PartName === "string") {
        overrides.set(PartName.toLowerCase(), xml);
      }
    },
    undefined,
    () => false,
  );
  if (scan.status !== "scanned") {
    return null;
  }
  return (path: string) => {
    const key = path.toLowerCase();
    const extension = key.slice(key.lastIndexOf(".") + 1);
    return overrides.get(`/${key}`) ?? defaults.get(extension) ?? false;
  };
};

// Remove editing checks only after Stella adopts Folio 0.111.0.
// Keep checking both comparison inputs until a later Folio release
// preserves grouped shapes in redlines.
export const canEditDocxShapes = async (
  bytes: Uint8Array | ArrayBuffer,
): Promise<boolean> => {
  const checked = await Result.tryPromise(async () => {
    const zip = await readDocxZip(bytes);
    const manifest = await zip.entry("[Content_Types].xml")?.text();
    const isXml = manifest ? xmlParts(manifest) : null;
    if (isXml === null) {
      return false;
    }
    for (const entry of zip.entries()) {
      if (entry.path === "[Content_Types].xml" || !isXml(entry.path)) {
        continue;
      }
      if (!canEditStory(await entry.text())) {
        return false;
      }
    }
    return true;
  });
  return checked.unwrapOr(false);
};
