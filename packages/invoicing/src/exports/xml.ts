/**
 * Matches control characters (`\p{Cc}`), lone surrogates (valid supplementary
 * surrogate pairs are decoded as single code points under `/u` and never match
 * `[\uD800-\uDFFF]`), U+FFFE/U+FFFF, and the five XML entity characters.
 */
const XML_ESCAPE_CANDIDATE_RE = /[\p{Cc}\uD800-\uDFFF\uFFFE\uFFFF&<>"']/gu;

const replaceXmlChar = (match: string): string => {
  switch (match) {
    case "&":
      return "&amp;";
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case '"':
      return "&quot;";
    case "'":
      return "&apos;";
    default: {
      const code = match.codePointAt(0) ?? 0;
      if (
        code === 0x9 ||
        code === 0xa ||
        code === 0xd ||
        (code >= 0x7f && code <= 0x9f)
      ) {
        return match;
      }
      return "";
    }
  }
};

const escapeXml = (value: string): string =>
  value.replace(XML_ESCAPE_CANDIDATE_RE, replaceXmlChar);

/** Identifiers must survive XML 1.0 character filtering and newline normalization. */
export const xmlIdentifierFits = (value: string) =>
  value.trim() !== "" &&
  !value.includes("\r") &&
  value.replace(XML_ESCAPE_CANDIDATE_RE, (match) =>
    replaceXmlChar(match) === "" ? "" : match,
  ) === value;

/** An element's children: nested nodes, or nothing for an omitted element. */
export type XmlContent = string | null | undefined | false | XmlContent[];

type XmlAttributes = Record<string, string | null | undefined>;

const attributesText = (attributes: XmlAttributes | undefined): string =>
  Object.entries(attributes ?? {})
    .filter(
      (entry): entry is [string, string] =>
        entry[1] !== null && entry[1] !== undefined,
    )
    // XML parsers replace literal whitespace in attributes with spaces.
    .map(([name, value]) => {
      const attribute = escapeXml(value)
        .replaceAll("\t", "&#9;")
        .replaceAll("\n", "&#10;")
        .replaceAll("\r", "&#13;");
      return ` ${name}="${attribute}"`;
    })
    .join("");

const flatten = (node: XmlContent): string => {
  if (Array.isArray(node)) {
    return node.map(flatten).join("");
  }
  return typeof node === "string" ? node : "";
};

/** An element wrapping other elements; omitted when it has no content. */
export const el = (
  name: string,
  children: XmlContent,
  attributes?: XmlAttributes,
): string => {
  const inner = flatten(children);
  return inner === "" && attributes === undefined
    ? ""
    : `<${name}${attributesText(attributes)}>${inner}</${name}>`;
};

/** A text element; omitted when the value is absent or blank. */
export const text = (
  name: string,
  value: string | number | boolean | null | undefined,
  attributes?: XmlAttributes,
): string => {
  if (value === null || value === undefined) {
    return "";
  }
  const rendered = String(value);
  return rendered.trim() === ""
    ? ""
    : `<${name}${attributesText(attributes)}>${escapeXml(rendered)}</${name}>`;
};

/** A text element the schema requires, emitted even when empty. */
export const mandatoryText = (
  name: string,
  value: string | number | null | undefined,
  attributes?: XmlAttributes,
): string =>
  `<${name}${attributesText(attributes)}>${escapeXml(value === null || value === undefined ? "" : String(value))}</${name}>`;

export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';
