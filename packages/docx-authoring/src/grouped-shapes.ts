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
// Inline containers whose text box the editor does not write back.
const CONTAINERS = new Set([
  "bdo",
  "customXml",
  "dir",
  "fldSimple",
  "hyperlink",
  "smartTag",
]);
// Of these, the ones that write back a content control right inside them, as
// long as it holds no tracked change.
const CONTROL_KEEPERS = new Set(["fldSimple", "hyperlink"]);
const REVISIONS = new Set(["del", "ins", "moveFrom", "moveTo"]);
const WORD_NAMESPACES: ReadonlySet<string | undefined> = new Set([
  OOXML_NS.w,
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);
const localName = (element: XmlElement | null | undefined) =>
  element?.name?.split(":").at(-1) ?? "";
type Picture = { parts: number; box: boolean };

const canEditStory = (xml: string): boolean => {
  if (!xml.includes("txbxContent")) {
    return true;
  }
  const pictures = new WeakMap<XmlElement, Picture>();
  const fallback = new WeakSet<XmlElement>();
  const groups: Picture[] = [];
  const contained = new WeakMap<XmlElement, "unwritten" | "control">();
  const containedBoxes: XmlElement[] = [];
  const scan = scanStreamingXmlElements(
    xml,
    ({ element, parent }) => {
      const ns = element.namespaceUri;
      const name = localName(element);
      if (
        (ns === OOXML_NS.mc && name === "Fallback") ||
        (parent && fallback.has(parent))
      ) {
        fallback.add(element);
        return;
      }
      const isWord = WORD_NAMESPACES.has(ns);
      let place = parent && contained.get(parent);
      if ((isWord && name === "p") || name === "wgp" || name === "wpc") {
        // A paragraph and a drawing group each start anew.
        place = undefined;
      } else if (
        isWord &&
        (CONTAINERS.has(name) || (place === "control" && REVISIONS.has(name)))
      ) {
        place = "unwritten";
      } else if (
        isWord &&
        name === "sdt" &&
        place !== undefined &&
        CONTROL_KEEPERS.has(localName(parent))
      ) {
        place = "control";
      }
      if (place !== undefined) {
        contained.set(element, place);
      }
      if (place === "unwritten" && isWord && name === "txbxContent") {
        containedBoxes.push(element);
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
    containedBoxes.length === 0 &&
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
    return (
      overrides.get(`/${key}`) ?? defaults.get(extension) ?? extension === "xml"
    );
  };
};

// Checks every XML part of the package; a comparison checks both inputs.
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
