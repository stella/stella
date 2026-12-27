import { Result } from "better-result";
import * as v from "valibot";

import { load } from "@stll/html";
import { type AnyNode, isTag, isText } from "@stll/html/nodes";
import { letterSpacingJoins } from "@stll/text-normalize";

// Unicode White_Space excludes the byte order mark that JavaScript \s consumes.
export class Stream {
  static readonly gaps = /\p{White_Space}+/gu;
  static readonly compact = (s: string, stored = false) =>
    s.replace(Stream.gaps, () => (stored ? "" : " ")).replace(/^ | $/gu, "");
  text = "";
  spaces = new Set<number>();
  edges = new Set<number>();
  breaks = new Set<number>();
  marks: [kind: string, start: number, end: number, target: string][] = [];
  headings = new Map<number, number>();
  markers = new Map<number, string>();
  gap(i: number) {
    return this.spaces.has(i) || this.edges.has(i) || this.breaks.has(i);
  }
  letterGaps = new Set<number>();
  add(value: string, source = false) {
    const joins = new Set(source ? letterSpacingJoins(value) : []);
    let cursor = 0;
    for (const { index, 0: gap } of value.matchAll(Stream.gaps)) {
      this.text += value.slice(cursor, index);
      this.spaces.add(this.text.length);
      cursor = index + gap.length;
      if (gap === " " && joins.has(index)) {
        this.letterGaps.add(this.text.length);
      }
    }
    this.text += value.slice(cursor);
  }
  mark(kind: string, start: number, target = "") {
    this.marks.push([kind, start, this.text.length, target]);
  }
}

const blockTags =
  /^(?:p|div|center|li|ul|ol|tr|td|th|table|hr|blockquote|pre|h[1-6])$/u;
const markTags = new Map([
  ["sup", "call"],
  ["td", "cell"],
  ["th", "cell"],
  ["tr", "tr"],
  ["table", "table"],
]);
function visit(nodes: AnyNode[], out: Stream, depth = 0): boolean {
  if (depth > 80) {
    return false;
  }
  for (const node of nodes) {
    if (isText(node)) {
      out.add(node.data, true);
      continue;
    }
    if (!isTag(node)) {
      continue;
    }
    const { name, attribs, children } = node;
    const start = out.text.length;
    if (name === "br" || name === "hr") {
      out.breaks.add(start);
    }
    if (!visit(children, out, depth + 1)) {
      return false;
    }
    const end = out.text.length;
    if (blockTags.test(name)) {
      out.edges.add(start);
      out.edges.add(end);
    }
    if (/^h[1-6]$/u.test(name)) {
      out.headings.set(start, end);
    }
    if (name === "a" && attribs["href"]) {
      out.mark("link", start, attribs["href"]);
    }
    if (attribs["role"] === "doc-footnote") {
      out.mark("note", start, attribs["id"]);
    }
    const kind = markTags.get(name);
    if (kind) {
      out.mark(kind, start);
    }
  }
  return true;
}
const docketLabels = ["Spisová značka:", "Senátní značka:"];
const labels = new Set([
  ...docketLabels,
  ...[
    "Soud|Datum rozhodnutí|ECLI|Typ rozhodnutí|Heslo|Dotčené předpisy",
    "Kategorie rozhodnutí|Název judikátu|Právní věta|Publikováno ve sbírce pod číslem",
    "Zveřejněno na webu|Důvod dovolání",
  ].flatMap((row) => row.split("|").map((label) => `${label}:`)),
]);
export type Furniture = { place: string; characters: number };
const navigation =
  "Rozhodnutí a stanoviska Nejvyššího soudu Zpět na list Nové hledání";
const citation =
  "Citace rozhodnutí Nejvyššího soudu by měla obsahovat formu rozhodnutí, označení soudu, datum rozhodnutí, spisovou značku, případně údaj o uveřejnění ve Sbírce soudních rozhodnutí a stanovisek a odkaz na zdroj. Vzor: usnesení Nejvyššího soudu ze dne 11. 11. 2001, sp. zn. 21 Cdo 123/2001, uveřejněné pod č. 11/2003 Sbírky soudních rozhodnutí a stanovisek, část ";

const { compact } = Stream;
function parsePage(html: string, part: number) {
  const $ = load(html);
  $("script,style,template,[hidden],noscript").remove();
  const hidden =
    /(?:^|;)\s*display\s*:\s*none\s*(?:!\s*important\s*)?(?:;|$)/iu;
  $("[style]")
    .filter((_, el) => hidden.test(el.attribs["style"] ?? ""))
    .remove();
  const furniture: Furniture[] = [];
  const page = new Stream();
  const body = $("body");
  const frame = body.children("div.frame-container").children(".frame-inner");
  const web = frame.length > 0;
  const root = web
    ? frame.children(".main_detail").children(".table-wrapper")
    : body;
  const record = (place: string, characters: number) =>
    furniture.push({ place: `${part}/${place}`, characters });
  if (web) {
    const header = frame.children(".list-intro-heading:first-child").remove();
    if (compact(header.text()) !== navigation) {
      return null;
    }
    record("list-intro-heading", navigation.length);
  } else {
    const back = root.children().first().filter("div.tlacitko").remove();
    if (compact(back.text()) || back.find('input:not([value="Zpět"])').length) {
      return null;
    }
    if (back.length) {
      record("tlacitko", 4);
    }
  }
  const id = web ? "tabl" : "box-table-a";
  const table = root.children().first().filter(`table#${id}`).remove();
  let publisher = false;
  function metadata() {
    const fields = new Map<string, string>();
    let docket: string | undefined;
    const rows = table.children("tbody,thead,tfoot").children("tr");
    for (const [index, row] of rows.toArray().entries()) {
      const cells = $(row).remove().children("td,th");
      const content = cells.last();
      const nested = content.find("table").remove();
      const label = compact(cells.first().text());
      const value = compact(content.text());
      const place = `${id}[${index}]`;
      const pair = cells.length === 2;
      if (nested.length) {
        const valid = pair
          ? label === "Ústavní stížnost:" && !value
          : cells.length === 1 && value === "Podána ústavní stížnost";
        if (!valid || publisher || nested.length !== 1) {
          return false;
        }
        publisher = true;
        if (part) {
          record(`${place}/note`, compact(nested.text()).length);
        } else if (!visit(nested.toArray(), page)) {
          return false;
        }
      } else if (!pair || fields.has(label)) {
        return false;
      } else if (web && index === 0) {
        if (
          value !== "citace citace s ECLI" ||
          content.children("a").length < 2 ||
          content.children(":not(a)").length
        ) {
          return false;
        }
        docket = label;
      } else if (!labels.has(label)) {
        return false;
      }
      fields.set(label, value);
      record(place, value.length + (pair ? label.length : 0));
    }
    const matches = docketLabels.some((k) => fields.get(k) === docket);
    return (
      !!fields.get("Soud:") &&
      !compact(table.text()) &&
      (!web || (!!docket && matches))
    );
  }
  if (!metadata()) {
    return null;
  }
  let judgment = root;
  if (web) {
    const span = root.children().first().filter("span").remove();
    judgment = span.children("span").last().remove();
    const caption = compact(span.text());
    const parts = ["trestní", "občanskoprávní a obchodní"];
    const captions = parts.map(
      (section) => `${citation}${section}, dostupné na www.nsoud.cz.`,
    );
    if (compact(body.text()) || !captions.includes(caption)) {
      return null;
    }
    record("tabl+span", caption.length);
  }
  const before = page.text.length;
  return visit(judgment.contents().toArray(), page) && page.text.length > before
    ? { page, furniture, publisher }
    : null;
}
const h = v.string();
const envelope = v.union([
  v.strictObject({ printHtml: h, webHtml: h }),
  v.strictObject({
    version: v.literal(1),
    parts: v.strictObject({ print: h, detail: h, listing: v.optional(h) }),
  }),
]);
export function extractRereadOriginal(rawBytes: Uint8Array) {
  const result = Result.try(() => {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    if (raw.trimStart().startsWith("<")) {
      return [raw];
    }
    const data = v.parse(envelope, JSON.parse(raw));
    return "parts" in data
      ? [data.parts.print, data.parts.detail]
      : [data.printHtml, data.webHtml];
  });
  const pages = result.isOk() ? result.value.map(parsePage) : null;
  return pages?.every((page) => page !== null) ? pages : null;
}
