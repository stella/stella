import { normalizeUnicode } from "@stll/text-normalize";

import type { MatterMapping } from "./matter-import.logic";

type Layout = {
  source: number;
  mapping: MatterMapping;
};

const header = (value: string) =>
  normalizeUnicode(value.trim(), "NFC")
    .toLowerCase()
    .replace(/[\s_-]+/gu, "");

/**
 * A report's Matter column is a display reference. A list's Matter ID is
 * an internal key. Neither is the matter's descriptive title. Keep all the
 * original cells so that users can still change a suggestion in preview.
 */
export const detectMatterExport = (
  headers: string[],
): Layout | null | "ambiguous" => {
  const keys = headers.map(header);
  const positions = (labels: string[]) =>
    keys.flatMap((key, index) => (labels.includes(key) ? [index] : []));
  const report = ["matter", "description", "client"];
  const list = ["matterid", "mattername", "clientname"];
  const matches = [report, list].filter((labels) =>
    labels.every((key) => keys.includes(key)),
  );
  const [signature] = matches;
  if (!signature) {
    return null;
  }
  if (matches.length > 1 || positions(signature).length !== signature.length) {
    return "ambiguous";
  }
  if (signature === report) {
    const ids = positions(["matterid", "id"]);
    if (ids.length > 1) {
      return "ambiguous";
    }
    const reference = keys.indexOf("matter");
    return {
      source: ids[0] ?? reference,
      mapping: {
        name: keys.indexOf("description"),
        reference,
        client: keys.indexOf("client"),
      },
    };
  }
  const references = positions([
    "filereference",
    "matterfilereference",
    "matternumber",
  ]);
  if (references.length > 1) {
    return "ambiguous";
  }
  return {
    source: keys.indexOf("matterid"),
    mapping: {
      name: keys.indexOf("mattername"),
      client: keys.indexOf("clientname"),
      reference: references[0] ?? -1,
    },
  };
};

/** Use a display reference as the interactive key only when the entire
 * column is usable. Mixed keys could collide with a real row number.
 * ZIP tables always need stable foreign keys, so they bypass this fallback. */
export const spreadsheetKey = (layout: Layout | null, rows: string[][]) => {
  if (!layout || layout.source !== layout.mapping.reference) {
    return layout?.source;
  }
  const seen = new Set<string>();
  for (const cells of rows) {
    const value = cells[layout.source]?.trim();
    if (!value || seen.has(value)) {
      return undefined;
    }
    seen.add(value);
  }
  return layout.source;
};
