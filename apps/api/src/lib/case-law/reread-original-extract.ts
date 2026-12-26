import { Result } from "better-result";
import { decodeHTML, decodeHTMLAttribute } from "entities";

import { isRecord } from "@/api/lib/type-guards";

type Element = { tag: string; attrs: Map<string, string>; children: Child[] };
type Child = Element | string;
const voidTags = new Set(["meta", "link", "br", "hr", "img", "input", "wbr"]);
const containers = new Set(
  "p div center li ul ol h1 h2 h3 h4 h5 h6 table tr td th".split(" "),
);
const hiddenTags = new Set(["style", "template"]);
const hidden = ({ attrs, tag }: Element) =>
  hiddenTags.has(tag) ||
  attrs.has("hidden") ||
  /(?:^|;)\s*display\s*:\s*none\s*(?:!\s*important\s*)?(?:;|$)/iu.test(
    attrs.get("style") ?? "",
  );

// A deliberately small grammar. No HTML error recovery that can move text into
// another paragraph or foster-parent text out of a table.
function tokenize(html: string): Element | null {
  const root: Element = { tag: "root", attrs: new Map(), children: [] };
  const stack = [root];
  let formEnd = false;
  const tagName = /<(\/?)([a-z][\w:-]*)/iuy;
  const attr =
    /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/uy;
  const whitespace = /\s*/uy;
  let i = 0;
  function attributes(node: Element) {
    const { tag } = node;
    while (true) {
      whitespace.lastIndex = i;
      whitespace.exec(html);
      i = whitespace.lastIndex;
      if (html[i] === ">") {
        i++;
        break;
      }
      if (voidTags.has(tag) && html.startsWith("/>", i)) {
        i += 2;
        break;
      }
      attr.lastIndex = i;
      const field = attr.exec(html);
      const key = field?.[1]?.toLowerCase();
      if (!field || !key) {
        return false;
      }
      // The publisher repeats layout attributes on the nested note grid.
      // Neither carries semantics. Ambiguous semantic attributes refuse.
      if (
        node.attrs.has(key) &&
        !(tag === "table" && (key === "cellspacing" || key === "cellpadding"))
      ) {
        return false;
      }
      node.attrs.set(
        key,
        decodeHTMLAttribute(field[2] ?? field[3] ?? field[4] ?? ""),
      );
      i = attr.lastIndex;
    }
    return true;
  }
  function close(parent: Element, node: Element) {
    const { tag } = node;
    if (
      tag === "form" &&
      !formEnd &&
      parent.tag === "body" &&
      !parent.children.some(meaningful)
    ) {
      formEnd = true;
      return true;
    }
    // The detail template leaves the two citation spans open until the
    // table wrapper ends. parsePage checks the exact wrapper and caption.
    if (
      tag === "div" &&
      parent.tag === "span" &&
      stack.at(-2)?.tag === "span" &&
      stack.at(-3)?.attrs.get("class") === "table-wrapper"
    ) {
      stack.length -= 2;
    }
    // The detail page ends its outer frame at </body>. Never infer the
    // end of a judgment element from this omission.
    if (
      tag === "body" &&
      parent.tag === "div" &&
      parent.attrs.get("class") ===
        "frame-container list-of-judgments-detail" &&
      stack.at(-2)?.tag === "body"
    ) {
      stack.pop();
    }
    if (tag === "p" && (parent.tag === "body" || parent.tag === "ul")) {
      parent.children.push(node);
      return true;
    }
    if (parent.tag === "p" && tag !== "p" && containers.has(tag)) {
      stack.pop();
    }
    return stack.pop()?.tag === tag;
  }
  while (i < html.length) {
    const parent = stack.at(-1);
    if (!parent) {
      return null;
    }
    if (html[i] !== "<") {
      const end = html.indexOf("<", i);
      const next = end === -1 ? html.length : end;
      parent.children.push(decodeHTML(html.slice(i, next)));
      i = next;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end === -1) {
        return null;
      }
      i = end + 3;
      continue;
    }
    if (html.slice(i, i + 9).toLowerCase() === "<!doctype" && parent === root) {
      i = html.indexOf(">", i) + 1;
      if (!i) {
        return null;
      }
      continue;
    }
    tagName.lastIndex = i;
    const match = tagName.exec(html);
    const tag = match?.[2]?.toLowerCase();
    if (!tag || tag === "script" || tag === "noscript") {
      return null;
    }

    i = tagName.lastIndex;
    const node: Element = { tag, attrs: new Map(), children: [] };
    if (!attributes(node)) {
      return null;
    }
    if (match?.[1]) {
      if (!close(parent, node)) {
        return null;
      }
      continue;
    }
    if (parent.tag === "p" && containers.has(tag)) {
      stack.pop();
    }
    const owner = stack.at(-1);
    if (!owner || stack.length > 64) {
      return null;
    }
    owner.children.push(node);
    if (!voidTags.has(tag)) {
      stack.push(node);
    }
  }
  if (stack.length !== 1) {
    return null;
  }
  return bodyOf(root);
}
function bodyOf(root: Element) {
  const outer = root.children.filter(meaningful);
  const page =
    outer.length === 1 &&
    typeof outer[0] !== "string" &&
    outer[0]?.tag === "html"
      ? outer[0].children.filter(meaningful)
      : outer;
  if (typeof page[0] !== "string" && page[0]?.tag === "head") {
    if (
      !childrenOf(page[0]).every(
        (child) =>
          typeof child !== "string" &&
          ["title", "link", "meta"].includes(child.tag),
      )
    ) {
      return null;
    }
    page.shift();
  }
  const body = page.at(0);
  return page.length === 1 &&
    body !== undefined &&
    typeof body !== "string" &&
    body.tag === "body" &&
    !hidden(body)
    ? body
    : null;
}

function meaningful(child: Child) {
  return typeof child === "string" ? child.trim() !== "" : !hidden(child);
}
function visible(children: Child[], nested?: Element[]): string {
  return children
    .map((child) => {
      if (typeof child === "string") {
        return child;
      }
      if (hidden(child)) {
        return "";
      }
      if (nested && child.tag === "table") {
        nested.push(child);
        return "";
      }
      return child.tag === "br" ? " " : visible(child.children, nested);
    })
    .join("");
}
const compact = (s: string) => s.replace(/\s+/gu, " ").trim();
const childrenOf = (node: Element) => node.children.filter(meaningful);
function rowsOf(table: Element) {
  const rows: Element[][] = [];
  for (const node of childrenOf(table)) {
    if (typeof node === "string") {
      return null;
    }
    const members = ["thead", "tbody", "tfoot"].includes(node.tag)
      ? childrenOf(node)
      : [node];
    for (const tr of members) {
      if (typeof tr === "string" || tr.tag !== "tr") {
        return null;
      }
      const cells: Element[] = [];
      for (const cell of childrenOf(tr)) {
        if (typeof cell === "string" || !["td", "th"].includes(cell.tag)) {
          return null;
        }
        cells.push(cell);
      }
      if (!cells.length) {
        return null;
      }
      rows.push(cells);
    }
  }
  return rows.length ? rows : null;
}

export type Mark = {
  kind: "link" | "call";
  target: string;
  start: number;
  end: number;
};
export type OriginalLine = { text: string; edges: Set<number>; marks: Mark[] };
type OriginalCell = {
  line: OriginalLine;
  header: boolean;
  colSpan: string;
  rowSpan: string;
};
type OriginalBlock =
  | {
      kind: "text";
      line: OriginalLine;
      heading: boolean;
      note: string | undefined;
    }
  | { kind: "table"; publisher: boolean; rows: OriginalCell[][] };
const emptyLine = (): OriginalLine => ({
  text: "",
  edges: new Set(),
  marks: [],
});
const inlineTags = new Set(
  "span font b strong i em u tt a sup sub small big s strike br wbr".split(" "),
);
function append(child: Child, line: OriginalLine): boolean {
  if (typeof child === "string") {
    line.text += child.replace(/[\r\n]/gu, " ");
    return true;
  }
  if (hidden(child)) {
    line.edges.add(line.text.length);
    return true;
  }
  const { tag, attrs, children } = child;
  if (!inlineTags.has(tag)) {
    return false;
  }
  const start = line.text.length;
  line.edges.add(start);
  if (tag === "br") {
    line.text += "\n";
  }
  if (tag === "wbr") {
    line.text += "\u200b";
  }
  if (!children.every((part) => append(part, line))) {
    return false;
  }
  const end = line.text.length;
  line.edges.add(end);
  if (tag === "sup" || tag === "a") {
    const target = tag === "a" ? attrs.get("href") : "";
    if (target === undefined || end === start) {
      return false;
    }
    line.marks.push({
      kind: tag === "a" ? "link" : "call",
      target,
      start,
      end,
    });
  }
  return true;
}
function tableBlock(table: Element, publisher: boolean): OriginalBlock | null {
  const rows = rowsOf(table);
  if (!rows) {
    return null;
  }
  const grid: OriginalCell[][] = [];
  for (const row of rows) {
    const cells: OriginalCell[] = [];
    for (const { children, tag, attrs } of row) {
      const line = emptyLine();
      const parts = children.filter(meaningful);
      const only = parts.at(0);
      const contents =
        parts.length === 1 && typeof only !== "string" && only?.tag === "div"
          ? only.children
          : children;
      if (!contents.every((child) => append(child, line))) {
        return null;
      }
      cells.push({
        line,
        header: tag === "th",
        colSpan: attrs.get("colspan") ?? "1",
        rowSpan: attrs.get("rowspan") ?? "1",
      });
    }
    grid.push(cells);
  }
  return { kind: "table", publisher, rows: grid };
}

function collect(node: Element, blocks: OriginalBlock[]): boolean {
  let line = emptyLine();
  const flush = () => {
    if (line.text.trim()) {
      blocks.push({
        kind: "text",
        line,
        heading:
          /^h[1-6]$/u.test(node.tag) ||
          node.tag === "center" ||
          node.attrs.get("align") === "center",
        note:
          node.attrs.get("role") === "doc-footnote"
            ? (node.attrs.get("id") ?? "")
            : undefined,
      });
    }
    line = emptyLine();
  };
  for (const child of node.children) {
    if (
      typeof child === "string" ||
      hidden(child) ||
      inlineTags.has(child.tag)
    ) {
      if (!append(child, line)) {
        return false;
      }
    } else {
      flush();
      if (child.tag === "table") {
        const table = tableBlock(child, false);
        if (!table) {
          return false;
        }
        blocks.push(table);
      } else if (
        !containers.has(child.tag) ||
        ["td", "th", "tr"].includes(child.tag) ||
        !collect(child, blocks)
      ) {
        return false;
      }
    }
  }
  flush();
  return true;
}

const docketLabels = ["Spisová značka:", "Senátní značka:"];
const labels = new Set([
  "Soud:",
  "Datum rozhodnutí:",
  ...docketLabels,
  "ECLI:",
  "Typ rozhodnutí:",
  "Heslo:",
  "Dotčené předpisy:",
  "Kategorie rozhodnutí:",
  "Název judikátu:",
  "Právní věta:",
  "Publikováno ve sbírce pod číslem:",
  "Zveřejněno na webu:",
  "Důvod dovolání:",
]);
export type Furniture = { place: string; characters: number };
type Page = { blocks: OriginalBlock[]; furniture: Furniture[] };
function citationButtons(content: Element, value: string) {
  return (
    value === "citace citace s ECLI" &&
    childrenOf(content).every(
      (child) => typeof child !== "string" && child.tag === "a",
    )
  );
}
function metadata(table: Element, page: Page) {
  const rows = rowsOf(table);
  if (!rows) {
    return false;
  }
  const seen = new Set<string>();
  const detail = table.attrs.get("id") === "tabl";
  let citationDocket: string | undefined;
  let listedDocket: string | undefined;
  for (const [index, cells] of rows.entries()) {
    const first = cells.at(0);
    if (!first) {
      return false;
    }
    const label = compact(visible(first.children));
    const place = `${detail ? "tabl" : "box-table-a"}[${index}]`;
    const single = cells.length === 1;
    const content = single ? first : cells.at(1);
    if (!content || cells.length > 2) {
      return false;
    }
    const nested: Element[] = [];
    const value = compact(visible(content.children, nested));
    if (label === "Soud:" && !value) {
      return false;
    }
    const inner = nested.at(0);
    if (detail && index === 0) {
      // Navigation repeats the docket printed in a labelled row below.
      if (single || inner || !citationButtons(content, value)) {
        return false;
      }
      citationDocket = label;
    } else if (inner) {
      if (
        nested.length !== 1 ||
        page.blocks.length ||
        !(single
          ? value === "Podána ústavní stížnost"
          : label === "Ústavní stížnost:" && !value)
      ) {
        return false;
      }
      const note = tableBlock(inner, true);
      if (!note) {
        return false;
      }
      page.blocks.push(note);
    } else if (single || !labels.has(label) || seen.has(label)) {
      return false;
    }
    if (docketLabels.includes(label)) {
      listedDocket = value;
    }
    seen.add(label);
    page.furniture.push({
      place,
      characters: (single ? 0 : label.length) + value.length,
    });
  }
  return (
    seen.has("Soud:") &&
    (!detail ||
      (citationDocket !== undefined && citationDocket === listedDocket))
  );
}

const navigation =
  "Rozhodnutí a stanoviska Nejvyššího soudu Zpět na list Nové hledání";
const citation =
  "Citace rozhodnutí Nejvyššího soudu by měla obsahovat formu rozhodnutí, označení soudu, datum rozhodnutí, spisovou značku, případně údaj o uveřejnění ve Sbírce soudních rozhodnutí a stanovisek a odkaz na zdroj. Vzor: usnesení Nejvyššího soudu ze dne 11. 11. 2001, sp. zn. 21 Cdo 123/2001, uveřejněné pod č. 11/2003 Sbírky soudních rozhodnutí a stanovisek, část ";
function parsePage(html: string): Page | null {
  const body = tokenize(html);
  if (!body) {
    return null;
  }
  const page: Page = { blocks: [], furniture: [] };
  let nodes = childrenOf(body);
  function take(tag: string, cls?: string) {
    const node = nodes.shift();
    return node !== undefined &&
      typeof node !== "string" &&
      node.tag === tag &&
      (!cls || node.attrs.get("class") === cls)
      ? node
      : null;
  }
  function descend(cls: string) {
    const node = take("div", cls);
    if (!node || nodes.length) {
      return false;
    }
    nodes = childrenOf(node);
    return true;
  }
  const first = nodes.at(0);
  const web =
    typeof first !== "string" &&
    first?.attrs.get("class") === "frame-container list-of-judgments-detail";
  if (web) {
    if (
      !descend("frame-container list-of-judgments-detail") ||
      !descend("frame-inner")
    ) {
      return null;
    }
    const header = take("div", "list-intro-heading");
    if (
      !header ||
      compact(visible(header.children)) !== navigation ||
      !descend("main_detail") ||
      !descend("table-wrapper")
    ) {
      return null;
    }
    page.furniture.push({
      place: "list-intro-heading",
      characters: navigation.length,
    });
  } else if (typeof first !== "string" && first?.tag === "div") {
    const back = take("div", "tlacitko");
    if (
      !back ||
      visible(back.children).trim() ||
      !childrenOf(back).every(
        (child) =>
          typeof child !== "string" &&
          (child.tag === "br" ||
            (child.tag === "input" && child.attrs.get("value") === "Zpět")),
      )
    ) {
      return null;
    }
    page.furniture.push({ place: "tlacitko", characters: 4 });
  }
  const table = take("table");
  if (
    !table ||
    table.attrs.get("id") !== (web ? "tabl" : "box-table-a") ||
    !metadata(table, page)
  ) {
    return null;
  }
  if (web) {
    const span = take("span");
    if (!span || nodes.length) {
      return null;
    }
    const index = span.children.findIndex(
      (child) => typeof child !== "string" && child.tag === "span",
    );
    if (index !== span.children.length - 1) {
      return null;
    }
    const text = compact(visible(span.children.slice(0, index)));
    if (
      !["trestní", "občanskoprávní a obchodní"].some(
        (part) => text === `${citation}${part}, dostupné na www.nsoud.cz.`,
      )
    ) {
      return null;
    }
    page.furniture.push({ place: "tabl+span", characters: text.length });
    const inner = span.children[index];
    if (inner === undefined || typeof inner === "string") {
      return null;
    }
    nodes = inner.children;
  }
  if (
    !collect({ ...body, children: nodes }, page.blocks) ||
    !page.blocks.some((b) => b.kind === "text" || !b.publisher)
  ) {
    return null;
  }
  return page;
}

function pagesOf(raw: string) {
  if (raw.trimStart().startsWith("<")) {
    return [raw];
  }
  const decoded = Result.try((): unknown => JSON.parse(raw));
  if (decoded.isErr() || !isRecord(decoded.value)) {
    return null;
  }
  const data = decoded.value;
  if (
    Object.keys(data).length === 2 &&
    typeof data["printHtml"] === "string" &&
    typeof data["webHtml"] === "string"
  ) {
    return [data["printHtml"], data["webHtml"]];
  }
  const parts = data["parts"];
  if (
    data["version"] !== 1 ||
    Object.keys(data).length !== 2 ||
    !isRecord(parts) ||
    !Object.keys(parts).every(
      (key) =>
        ["print", "detail", "listing"].includes(key) &&
        typeof parts[key] === "string",
    )
  ) {
    return null;
  }
  return typeof parts["print"] === "string" &&
    typeof parts["detail"] === "string"
    ? [parts["print"], parts["detail"]]
    : null;
}

export function extractRereadOriginal(rawBytes: Uint8Array) {
  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(rawBytes),
  );
  if (decoded.isErr()) {
    return null;
  }
  const pages = pagesOf(decoded.value);
  if (!pages) {
    return null;
  }
  const originals: Page[] = [];
  for (const html of pages) {
    const page = parsePage(html);
    if (!page) {
      return null;
    }
    originals.push(page);
  }
  return originals;
}
