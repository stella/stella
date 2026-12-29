import type { Document, Element } from "slimdom";

export type WordPlace =
  | "body"
  | "header"
  | "footer"
  | "footnote"
  | "endnote"
  | "equation"
  | "textBox"
  | "comment";

const stories = new Map<string, WordPlace>([
  ["document", "body"],
  ["hdr", "header"],
  ["ftr", "footer"],
  ["footnotes", "footnote"],
  ["endnotes", "endnote"],
  ["comments", "comment"],
]);
const isEquationText = (node: Element) =>
  node.localName === "t" &&
  (node.namespaceURI ===
    "http://schemas.openxmlformats.org/officeDocument/2006/math" ||
    node.namespaceURI === "http://purl.oclc.org/ooxml/officeDocument/math");

const placeOf = (element: Element, fallback: WordPlace): WordPlace => {
  for (
    let parent = element.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    if (parent.localName === "oMath") {
      return "equation";
    }
    if (parent.localName === "txbxContent") {
      return "textBox";
    }
  }
  return fallback;
};
const child = (node: Element | undefined, name: string) =>
  node?.children.find(
    (item) =>
      item.namespaceURI === node.namespaceURI && item.localName === name,
  );
const value = (node: Element | undefined, name = "val") =>
  node?.getAttributeNS(node.namespaceURI, name) ?? undefined;
const on = (node: Element | undefined) =>
  node && !["off", "0", "false"].includes(value(node) ?? "");

const conditionalVisibility = (node: Element) =>
  node.children.some((item) => {
    if (
      item.localName !== "tblStylePr" ||
      item.namespaceURI !== node.namespaceURI
    ) {
      return false;
    }
    const props = child(item, "rPr");
    return Boolean(on(child(props, "vanish")) || child(props, "webHidden"));
  });

type Style = {
  conditional: boolean;
  base: string | undefined;
  hidden: boolean;
  web: boolean | undefined;
};
const hiddenByStyle = (
  styles: Map<string, Style>,
  selected: string | undefined,
) => {
  let id = selected;
  const seen = new Set<string>();
  let conditional = false;
  let hidden = false;
  let web: boolean | undefined;
  while (id && !seen.has(id)) {
    seen.add(id);
    const style = styles.get(id);
    if (style?.hidden) {
      hidden = !hidden;
    }
    conditional ||= style?.conditional === true;
    web ??= style?.web;
    id = style?.base;
  }
  return { hidden, web, conditional };
};

// Declarations alone can be unused. Resolve only styles actually selected by a
// text run, after reading all parts (styles may follow the document in the ZIP).
export const downloadFindings = (
  isWord: (element: Element) => boolean,
  tracked: RegExp,
) => {
  const changes = new Set<WordPlace>();
  const hidden = new Set<WordPlace>();
  const comments = new Set<string>();
  const anchors = new Map<string, WordPlace>();
  const styles = new Map<string, Style>();
  const inherited = new Map<
    string,
    {
      place: WordPlace;
      table: string | null | undefined;
      paragraph: string | undefined;
      character: string | undefined;
      visible: boolean;
      webVisible: boolean;
    }
  >();
  let defaultHidden = false;
  let defaultWeb = false;
  let defaultCharacter: string | undefined;
  let defaultTable: string | undefined;
  let defaultParagraph: string | undefined;
  let valid = true;
  const readText = (node: Element, story: WordPlace) => {
    const run = node.parentElement;
    if (!run || run.localName !== "r" || !node.textContent?.trim()) {
      return;
    }
    const properties = run.children.find(
      (item) => isWord(item) && item.localName === "rPr",
    );
    const place = placeOf(node, story);
    const vanish = child(properties, "vanish");
    const web = child(properties, "webHidden");
    if (on(vanish) || on(web)) {
      hidden.add(place);
      return;
    }
    if (vanish && web) {
      return;
    }
    let p = run.parentElement;
    while (p && p.localName !== "p") {
      p = p.parentElement;
    }
    const paragraph = value(child(child(p ?? undefined, "pPr"), "pStyle"));
    const character = value(child(properties, "rStyle"));
    let table = p?.parentElement;
    while (table && table.localName !== "tbl") {
      table = table.parentElement;
    }
    const style = {
      table: table ? value(child(child(table, "tblPr"), "tblStyle")) : null,
      place,
      paragraph,
      character,
      visible: Boolean(vanish),
      webVisible: Boolean(web),
    };
    inherited.set(JSON.stringify(style), style);
  };
  const readStyle = (node: Element) => {
    const id = value(node, "styleId");
    if (id) {
      const web = child(child(node, "rPr"), "webHidden");
      styles.set(id, {
        conditional: conditionalVisibility(node),
        web: web ? Boolean(on(web)) : undefined,
        base: value(child(node, "basedOn")),
        hidden: Boolean(on(child(child(node, "rPr"), "vanish"))),
      });
      if (["1", "true", "on"].includes(value(node, "default") ?? "")) {
        if (value(node, "type") === "paragraph") {
          defaultParagraph = id;
        }
        if (value(node, "type") === "table") {
          defaultTable = id;
        }
        if (value(node, "type") === "character") {
          defaultCharacter = id;
        }
      }
    }
  };
  const document = (doc: Document, path: string) => {
    const root = doc.documentElement;
    if (!root || !isWord(root)) {
      return;
    }
    const story = stories.get(root.localName);
    if (path === "word/document.xml" && !child(root, "body")) {
      valid = false;
    }
    if (root.localName === "styles") {
      const defaults = child(
        child(child(root, "docDefaults"), "rPrDefault"),
        "rPr",
      );
      defaultHidden = Boolean(on(child(defaults, "vanish")));
      defaultWeb = Boolean(on(child(defaults, "webHidden")));
    }
    for (const node of doc.getElementsByTagNameNS("*", "*")) {
      if (
        story &&
        node.namespaceURI ===
          "http://schemas.microsoft.com/office/word/2010/wordml" &&
        tracked.test(node.localName)
      ) {
        changes.add(placeOf(node, story));
      }
      if (story && isEquationText(node)) {
        readText(node, story);
      }
      if (!isWord(node)) {
        continue;
      }
      if (node.localName === "style") {
        readStyle(node);
      }
      if (!story) {
        continue;
      }
      if (node.localName === "altChunk" || node.localName === "subDoc") {
        valid = false;
      }
      if (tracked.test(node.localName)) {
        changes.add(placeOf(node, story));
      }
      if (node.localName === "comment") {
        comments.add(value(node, "id") ?? "");
      }
      if (
        node.localName === "commentReference" ||
        node.localName === "commentRangeStart"
      ) {
        anchors.set(value(node, "id") ?? "", placeOf(node, story));
      }
      if (node.localName === "t" || node.localName === "delText") {
        readText(node, story);
      }
    }
  };
  const result = () => {
    for (const run of inherited.values()) {
      const table = hiddenByStyle(
        styles,
        run.table === null ? undefined : (run.table ?? defaultTable),
      );
      // Conditional visibility depends on the cell and table layout. Do not
      // describe a file as clean or assert a location we cannot establish.
      if (table.conditional) {
        return { status: "unavailable" as const };
      }
      const paragraph = hiddenByStyle(
        styles,
        run.paragraph ?? defaultParagraph,
      );
      const character = hiddenByStyle(
        styles,
        run.character ?? defaultCharacter,
      );
      // vanish toggles at each style layer. An explicit off on the run wins.
      const concealed =
        (defaultHidden !== table.hidden) !==
        (paragraph.hidden !== character.hidden);
      const webHidden =
        character.web ?? paragraph.web ?? table.web ?? defaultWeb;
      if ((!run.visible && concealed) || (!run.webVisible && webHidden)) {
        hidden.add(run.place);
      }
    }
    const locations = new Set<WordPlace>();
    for (const id of comments) {
      locations.add(anchors.get(id) ?? "comment");
    }
    return valid
      ? {
          status: "checked" as const,
          changes: [...changes],
          comments: [...locations],
          hidden: [...hidden],
        }
      : { status: "unavailable" as const };
  };
  return { document, result };
};
