// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: replacing static Record lookup tables with Map preserves identical parser output.
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: shared exclusion and text helpers discard the same script/style content as the existing walks; page-chrome text normalization uses the shared normalizeUnicode owner with the same NFC form.
// parser-output-unchanged: validation reads the source paragraphs directly, as the markup built from them parsed to.
/**
 * CourtListener's HTML columns: `html_with_citations` where it holds HTML,
 * `html_lawbox`, `html_columbia`, `html_anon_2020`, `html`, and the
 * cluster's `headmatter`. Each is one publisher's conversion of the same
 * kind of document, so they share one vocabulary and one walk; a column's
 * entry point differs only in what its markup proves about note boundaries.
 *
 * `html_with_citations` is another column's HTML with citation links added:
 * its notes are marked where that column's notes are.
 */

import { panic } from "better-result";

import {
  isExcludedHtmlTag,
  visibleHtmlText,
} from "@stll/case-law-parsers/shared-inlines";
import { validationParagraphs } from "@stll/case-law-parsers/validate-ast";
import type * as cheerio from "@stll/html";
import {
  type Element,
  hasChildren,
  isTag,
  isText,
  type ParentNode,
} from "@stll/html/nodes";
import { escapeMarks } from "@stll/html/stray-marks";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  type BodyVocabulary,
  conservesText,
  courtListenerNodeText,
  createUnitBuilder,
  type DraftRole,
  graphicsIn,
  type NoteCall,
  type PageAnchor,
  sourceTextOf,
  walkBody,
} from "./blocks";
import { loadHtml, rootOf, spendDomNodes } from "./column-tree";
import type { FormatInput } from "./harvard-xml";
import { unitClass } from "./opinion-class";
import {
  blockAllowance,
  type FormatParse,
  TEXT_CANDIDATE_UNUSABLE,
  type TextBudget,
  type TextUnit,
} from "./outcome";
import { applyEdits, WalkRanges } from "./walk-ranges";

export const COURTLISTENER_HTML_FORMATS = [
  "html_with_citations",
  "html_lawbox",
  "html_columbia",
  "html_anon_2020",
  "html",
] as const;

export type CourtListenerHtmlFormat =
  (typeof COURTLISTENER_HTML_FORMATS)[number];

// Start at one root. Cheerio otherwise checks each child against all its
// siblings for duplicate search roots. Its scoped walk includes the root.
const descendants = (root: cheerio.Cheerio<ParentNode>, selector: string) =>
  root
    .find(`:scope ${selector}`)
    .toArray()
    .filter((node) => node !== root[0]);

const nameOf = (element: Element): string =>
  (element.name.split(":").at(-1) ?? element.name).toLowerCase();

const classesOf = (element: Element): readonly string[] =>
  (element.attribs["class"] ?? "").split(/\s+/u);

const hasClass = (element: Element, name: string): boolean =>
  classesOf(element).includes(name);

const attribute = (element: Element, name: string): string | undefined => {
  const value = element.attribs[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

const INLINES = new Set([
  "a",
  "abbr",
  "b",
  "big",
  "bracketnum",
  "cite",
  "code",
  "content",
  "counselor",
  "courtname",
  "cross_reference",
  "del",
  "dfn",
  "em",
  "emphasis",
  "extracted-citation",
  "font",
  "footnotemark",
  "footnotereference",
  "i",
  "ins",
  "label",
  "mark",
  "page-number",
  "q",
  "s",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "tt",
  "u",
]);

const CONTAINERS = new Set([
  "article",
  "body",
  "bodytext",
  "casebody",
  "center",
  "div",
  "dl",
  "excerpt",
  "footer",
  "header",
  "main",
  "ol",
  "section",
  "ul",
]);

const HEADINGS = new Set(["author", "h", "h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * Paragraph elements. The Harvard case-XML names appear in `headmatter` and
 * in HTML converted from that XML, and keep the roles the XML reader gives
 * them.
 */
const PARAGRAPHS: Readonly<Record<string, DraftRole>> = {
  address: "body",
  blockquote: "quote",
  dd: "body",
  disposition: "body",
  dt: "body",
  li: "body",
  p: "body",
  pre: "body",
  attorneys: "counsel",
  citation: "front-matter",
  correction: "apparatus",
  court: "front-matter",
  decisiondate: "front-matter",
  docketnumber: "front-matter",
  headnotes: "headnotes",
  history: "history",
  judges: "panel",
  otherdate: "front-matter",
  parties: "parties",
  seealso: "apparatus",
  summary: "summary",
  syllabus: "syllabus",
};

/**
 * The anonymized conversion's classed divisions. Its caption and summaries
 * are the publisher's, outside every opinion; `caseopinionby` is an
 * opinion's author line. Only divisions carry these: the generic column
 * reuses words like `parties` and `docket` on paragraphs of body text.
 */
const DIVISION_ROLES = new Map<string, DraftRole | "heading">(
  Object.entries({
    casename: "parties",
    caseopinionby: "heading",
    citations: "front-matter",
    counsel: "counsel",
    courtinfo: "front-matter",
    courtsummary: "summary",
    docketnumber: "front-matter",
    judges: "panel",
    panel: "panel",
    summaries: "apparatus",
  }),
);

const publisherRole = (element: Element): DraftRole | "heading" | undefined => {
  const tag = nameOf(element);
  const parent = element.parent;
  if (
    (tag === "statusnotice" || tag === "casehistory") &&
    parent !== null &&
    isTag(parent) &&
    hasClass(parent, "courtcasedochead")
  ) {
    return "front-matter";
  }
  if (tag !== "div") {
    return undefined;
  }
  for (const name of classesOf(element)) {
    const role = DIVISION_ROLES.get(name);
    if (role !== undefined) {
      return role;
    }
  }
  return undefined;
};

/**
 * A printed page marker. Its page is stated by a `label` attribute or as
 * printed (`*253`); the anonymized conversion's `number` attribute counts
 * markers, not pages, and is not read.
 */
const pageAnchor = (element: Element): PageAnchor | undefined => {
  const name = nameOf(element);
  const marker =
    name === "page-number" ||
    (name === "span" && hasClass(element, "star-pagination")) ||
    (name === "a" && hasClass(element, "page-label"));
  if (!marker) {
    return undefined;
  }
  return {
    type: "page-anchor",
    label:
      attribute(element, "label") ??
      attribute(element, "data-label") ??
      courtListenerNodeText(element).replace(/\s+/gu, "").replace(/^\*/u, ""),
  };
};

/** Whether `element` is a note, in any of the columns' markups. */
const isNote = (element: Element): boolean => {
  const name = nameOf(element);
  if (name === "footnote" || name === "footnote_body") {
    return true;
  }
  if (name !== "div") {
    return false;
  }
  if (hasClass(element, "footnote")) {
    return true;
  }
  // The anonymized conversion: `div.footnotes > ul > li > div#fn_…`.
  const id = element.attribs["id"] ?? "";
  let parent = element.parent;
  while (id.startsWith("fn_") && parent !== null && isTag(parent)) {
    if (nameOf(parent) === "div" && hasClass(parent, "footnotes")) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
};

/** Only reciprocal links with a printed mark are removable note furniture. */
const prepareNotes = (
  $: cheerio.CheerioAPI,
  notes: readonly Element[],
  ranges?: WalkRanges,
) => {
  const labels = new WeakMap<Element, string>();
  const callouts = new Map<string, { label: string; returnIds: Set<string> }>();
  const insideNote = (element: Element): boolean => {
    let parent = element.parent;
    while (parent !== null && isTag(parent)) {
      if (isNote(parent)) {
        return true;
      }
      parent = parent.parent;
    }
    return false;
  };
  $("a[href], footnotereference[anchoridref]").each((_, element) => {
    const href = element.attribs["href"] ?? "";
    const target =
      element.attribs["anchoridref"] ??
      (href.startsWith("#") ? href.slice(1) : "");
    const label = courtListenerNodeText(element).replace(/\s+/gu, " ").trim();
    if (target === "" || label === "" || insideNote(element)) {
      return;
    }
    const returnIds = new Set<string>();
    const ownId = attribute(element, "id");
    if (ownId !== undefined) {
      returnIds.add(ownId);
    }
    const parent = element.parent;
    if (parent !== null && isTag(parent) && nameOf(parent) === "sup") {
      const parentId = attribute(parent, "id");
      if (parentId !== undefined) {
        returnIds.add(parentId);
      }
    }
    const existing = callouts.get(target);
    if (existing === undefined) {
      callouts.set(target, { label, returnIds });
    } else if (existing.label === label) {
      for (const id of returnIds) {
        existing.returnIds.add(id);
      }
    }
  });
  let removed = 0;
  const targetIds = new WeakMap<Element, readonly string[]>();
  const unique = new Map<string, boolean>();
  for (const note of notes) {
    const ids = noteTargetIds(note, callouts);
    targetIds.set(note, ids);
    for (const id of ids) {
      unique.set(id, !unique.has(id));
    }
  }
  for (const note of notes) {
    const ids = targetIds.get(note) ?? [];
    const sourceId = ids.find((id) => callouts.has(id)) ?? "";
    const callout = callouts.get(sourceId);
    const label = attribute(note, "label") ?? callout?.label ?? "";
    labels.set(note, label);
    if (
      callout === undefined ||
      callout.label !== label ||
      !ids.some((id) => unique.get(id) && callouts.get(id) === callout)
    ) {
      continue;
    }
    const returns = new Set<Element>();
    for (const anchor of descendants($(note), "a[href]")) {
      const href = anchor.attribs["href"] ?? "";
      const printed = courtListenerNodeText(anchor).trim();
      // The return-arrow glyph is navigation too, but still needs reciprocity.
      if (
        !href.startsWith("#") ||
        !callout.returnIds.has(href.slice(1)) ||
        (printed !== label && printed !== "↩")
      ) {
        continue;
      }
      ranges?.remove({ note, anchor, sourceId, label: printed });
      removed += printed.length;
      returns.add(anchor);
    }
    for (const parent of new Set(Array.from(returns, (a) => a.parent))) {
      if (parent) {
        const kept = parent.children.filter(
          (c) => !isTag(c) || !returns.has(c),
        );
        $(parent).html($(kept));
      }
    }
  }
  return { labels, removed, targetIds };
};

/**
 * The ids a call can link a note by: its own, or a raised mark's inside it.
 * A note nested inside it answers for its own ids.
 */
const noteTargetIds = (
  note: Element,
  calls: ReadonlyMap<string, { label: string; returnIds: Set<string> }>,
) => {
  const own = attribute(note, "id");
  const ids = own ? [own] : [];
  let first = true;
  const label =
    attribute(note, "label") ?? (own ? calls.get(own)?.label : undefined);
  const visit = (element: Element) => {
    for (const child of element.children) {
      if (isText(child) && child.data.trim()) {
        first = false;
      }
      if (!isTag(child) || isNote(child)) {
        continue;
      }
      const id = attribute(child, "id");
      if (id && nameOf(child) === "sup") {
        const call = calls.get(id);
        const printed = courtListenerNodeText(child).trim();
        const back = (a: Element) =>
          nameOf(a) === "a" &&
          call?.returnIds.has((attribute(a, "href") ?? "").slice(1)) &&
          attribute(a, "href")?.startsWith("#");
        if (
          printed === call?.label &&
          (!label || label === printed) &&
          (first ||
            (child.parent && isTag(child.parent) && back(child.parent)) ||
            child.children.some((c) => isTag(c) && back(c)))
        ) {
          ids.push(id);
        }
      }
      visit(child);
    }
  };
  visit(note);
  return ids;
};

/**
 * HTML repair may close Columbia's custom element at an intervening </p>.
 * Each literal note span must have the same explicit end in the parsed tree;
 * otherwise every scope in this candidate is unproven. Never infer safety
 * from the column name or from another well-formed note in the same row.
 */
const noteSpanDefects = (text: string, notes: readonly Element[]): number => {
  const spans = new Map<number, number>();
  const opened: number[] = [];
  let defects = 0;
  for (const token of text.matchAll(/<\/?footnote_body\b[^>]*>/giu)) {
    if (token[0].startsWith("</")) {
      const start = opened.pop();
      if (start === undefined) {
        defects += 1;
      } else {
        spans.set(start, token.index);
      }
    } else {
      opened.push(token.index);
    }
  }
  for (const start of opened) {
    spans.set(start, -1);
  }
  for (const note of notes) {
    if (nameOf(note) !== "footnote_body") {
      continue;
    }
    const location = note.sourceCodeLocation;
    const start = location?.startOffset;
    const end = start === undefined ? undefined : spans.get(start);
    if (end === undefined || location?.endTag?.startOffset !== end) {
      defects += 1;
    }
    if (start !== undefined) {
      spans.delete(start);
    }
  }
  return defects + spans.size;
};

/** Leading layout headings describe the case, not the court's reasoning. */
const captionElements = (root: ParentNode): WeakSet<Element> => {
  const captions = new WeakSet<Element>();
  const classes = new Set(["case_cite", "parties", "docket", "court", "date"]);
  const mark = (element: Element) => {
    captions.add(element);
    for (const child of element.children) {
      if (isTag(child)) {
        mark(child);
      }
    }
  };
  const visit = (container: ParentNode): boolean => {
    for (const child of container.children) {
      if (isText(child)) {
        if (child.data.trim() !== "") {
          return true;
        }
        continue;
      }
      if (!isTag(child)) {
        continue;
      }
      const name = nameOf(child);
      if (isExcludedHtmlTag(name) || ["template", "title"].includes(name)) {
        continue;
      }
      const caption =
        name === "center" ||
        name === "h1" ||
        (name === "p" && classesOf(child).some((value) => classes.has(value)));
      if (caption && !/^ORDER\.?$/u.test(courtListenerNodeText(child).trim())) {
        mark(child);
        continue;
      }
      if (
        name === "p" ||
        name === "pre" ||
        name === "table" ||
        HEADINGS.has(name)
      ) {
        return true;
      }
      if (visit(child)) {
        return true;
      }
    }
    return false;
  };
  visit(root);
  return captions;
};

const vocabularyFor = (
  { labels, targetIds }: ReturnType<typeof prepareNotes>,
  captions: WeakSet<Element>,
): BodyVocabulary => ({
  paragraphs: PARAGRAPHS,
  semantics: (element) =>
    captions.has(element) ? "front-matter" : publisherRole(element),
  headings: HEADINGS,
  containers: CONTAINERS,
  inlines: INLINES,
  opinion: (element) => {
    const name = nameOf(element);
    if (name === "opinion") {
      return { domType: attribute(element, "type") ?? null };
    }
    return name === "div" && hasClass(element, "opinion")
      ? { domType: attribute(element, "opiniontype") ?? null }
      : null;
  },
  footnote: (element) => {
    const label = labels.get(element);
    return label === undefined ? null : { label };
  },
  // Removed from the tree before the walk.
  backlink: () => false,
  pageAnchor,
  noteCall,
  noteIds: (note) => targetIds.get(note) ?? [],
});

/**
 * A call to a note: an in-document link or a note reference names its
 * note's id; a bare note mark names only its printed mark.
 */
const noteCall = (element: Element): NoteCall | null => {
  const name = nameOf(element);
  if (name === "footnotemark") {
    return { kind: "mark", mark: courtListenerNodeText(element) };
  }
  let target: string | undefined;
  if (name === "footnotereference") {
    target = attribute(element, "anchoridref");
  } else if (name === "a" && !hasClass(element, "page-label")) {
    target = /^#(.+)$/u.exec(attribute(element, "href") ?? "")?.[1];
  }
  return target === undefined ? null : { kind: "target", id: target };
};

/**
 * Whether the markup marks every note as one. Lawbox prints its notes as
 * ordinary paragraphs under a `NOTES` heading and the generic column mixes
 * marked notes with notes set inline, so neither proves a note boundary.
 * The citation column holds another column's markup and is read by what it
 * carries: the anonymized conversion's divisions, or Columbia's note bodies.
 * Added citation links establish no boundary around otherwise unmarked notes.
 */
const noteBoundaries = (
  format: CourtListenerHtmlFormat,
  root: cheerio.Cheerio<ParentNode>,
): TextUnit["boundaries"] => {
  switch (format) {
    case "html_anon_2020":
    case "html_columbia":
      return "markup";
    case "html_lawbox":
    case "html":
      return "layout";
    case "html_with_citations":
      return descendants(
        root,
        "div.courtcasedochead, div.courtcasedocbody, footnote_body",
      ).length > 0
        ? "markup"
        : "layout";
    default: {
      format satisfies never;
      return panic("Unhandled CourtListener HTML format");
    }
  }
};

/** Publisher links that name another document, not a place in this one. */
const publisherLinks = ($: cheerio.CheerioAPI, root: ParentNode): number =>
  descendants($(root), "a[href]").filter(
    (element) => !element.attribs["href"]?.startsWith("#"),
  ).length;

// Tags and landmarks alone never justify losing visible text.
export const PAGE_CHROME_SIGNATURES = {
  OSCN_MENU:
    "OSCN navigation Home Courts Court Dockets Legal Research Calendar Help Previous Case Top Of Index This Point in Index Citationize Next Case Print Only",
  COURT_MENU:
    "Home Courts Decisions Programs News Legal Research Court Records Quick Links",
  BAP_MENU:
    "About Us Clerk's Office Judges Directions Courthouse Visitor's Policy Employment Media Information Judicial Conduct and Disability How to File Notice of Appeal to the BAP Designation of Record and Statement of Issues One Document Motions or Responses Briefs Appendix Oral Argument Acknowledgement Form Notice of Appeal to the Circuit CM/ECF & PACER E-Filing (CM/ECF) Court Docket (PACER) Forms Fees Rules Argument Calendar Search Decisions",
  SITE_CONTROLS:
    "Search this site Home | Contact Us | Employment Contact the Webmaster",
  REPORTING_BANNER:
    "Law Reporting Bureau Thomas J.K. Smith, State Reporter Court Decisions Resources About Home All Court Decisions Decisions",
  REPORTING_FOOTER:
    "Court Decisions All Court Decisions Official Reports Service Bound Volumes Decision Search Resources RSS Feeds Style Manual Citation Tools Opinion Formatting & Privacy Guidelines Opinion Selection Criteria Legal Research Portal Site Index About About the Law Reporting Bureau About our Operations Contact Us Twitter Quick Contact Info 17 Lodge Street Albany, NY 12207 Phone: (518) 453-6900",
} as const;

const normalizePageChromeText = (text: string): string =>
  normalizeUnicode(text, "NFC").replace(/\s+/gu, " ").trim();

const pageChromeTextVocabulary = {
  paragraphs: PARAGRAPHS,
  headings: HEADINGS,
  containers: CONTAINERS,
  inlines: INLINES,
  opinion: () => null,
  footnote: () => null,
  backlink: () => false,
  pageAnchor: () => undefined,
} satisfies BodyVocabulary;

const pageChromeText = (element: Element): string =>
  normalizePageChromeText(
    sourceTextOf(element, pageChromeTextVocabulary).paragraphs.join(" "),
  );

type PageChrome =
  | { readonly type: "classified"; readonly excluded: readonly Element[] }
  | { readonly type: "unclassified" };

const opinionContentRoots = (
  $: cheerio.CheerioAPI,
  body: ParentNode,
): readonly ParentNode[] => {
  const explicitRoots = descendants(
    $(body),
    "opinion, div.opinion, div.courtcasedocbody, main, article",
  );
  if (explicitRoots.length > 0) {
    return explicitRoots;
  }
  const heading = descendants($(body), "h1").find(
    (element) => $(element).closest("header, footer, aside, nav").length === 0,
  );
  return [heading?.parent ?? body];
};

/** Page chrome is excluded only when its own text matches a reviewed signature. */
const pageChrome = ($: cheerio.CheerioAPI, body: ParentNode): PageChrome => {
  const roots = opinionContentRoots($, body);
  const rootSet = new WeakSet(roots);
  const rootAncestors = new WeakSet(
    roots.flatMap((root) => $(root).parents().toArray()),
  );
  const candidates = descendants(
    $(body),
    'header, footer, aside, nav, [role="navigation"], [role="banner"], [role="contentinfo"]',
  );
  const excluded: Element[] = [];
  const excludedSet = new WeakSet<Element>();
  for (const candidate of candidates) {
    const ancestors = $(candidate).parents().toArray();
    if (ancestors.some((ancestor) => excludedSet.has(ancestor))) {
      continue;
    }
    if (
      rootSet.has(candidate) ||
      rootAncestors.has(candidate) ||
      ancestors.some((ancestor) => rootSet.has(ancestor))
    ) {
      continue;
    }
    const normalizedText = pageChromeText(candidate);
    if (normalizedText === "") {
      continue;
    }
    const signatureMatch = Object.values(PAGE_CHROME_SIGNATURES).some(
      (signature) => signature === normalizedText,
    );
    if (!signatureMatch) {
      return { type: "unclassified" };
    }
    excluded.push(candidate);
    excludedSet.add(candidate);
  }
  return { type: "classified", excluded };
};

// These conversions put a complete second document into styled text runs.
// Only consume the terminal navigation form when it contains no prose.
const RETURN_FORM =
  /<div align="center">\s*<form method="LINK" action="\.\.\/\.\.\/slipidx\/(?:at_[12]_idxtable|aidxtable_3)\.shtml">\s*<input type="submit" value="Return to Decision List">\s*<\/form>\s*<\/div>\s*$/iu;
const WRAPPED_PAGE =
  /^<html>\s*<head>\s*<title>[^<]*<\/title>\s*<style>[^<]*<\/style>\s*<\/head>\s*<body(?: bgcolor=#ffffff)?>/iu;

const wrappedOpinion = ($: cheerio.CheerioAPI): string | null => {
  const outer = $("body");
  if (
    descendants(outer, "div > p.para0 > span.span0").length === 0 ||
    descendants(outer, "*").some(
      (element) => !["div", "p", "span", "a"].includes(nameOf(element)),
    )
  ) {
    return null;
  }
  const document = visibleHtmlText(outer).trim();
  let body: string | null = null;
  if (
    document.startsWith("<partyblock>") &&
    document.endsWith("</partyblock>")
  ) {
    body = document.slice("<partyblock>".length, -"</partyblock>".length);
  } else if (
    WRAPPED_PAGE.test(document) &&
    /<\/body>\s*<\/html>$/iu.test(document)
  ) {
    body = document
      .replace(WRAPPED_PAGE, "")
      .replace(/<\/body>\s*<\/html>$/iu, "");
  }
  if (body === null || !RETURN_FORM.test(body)) {
    return null;
  }
  const opinion = body.replace(RETURN_FORM, "");
  // An unfamiliar tag may be printed wording. Leave it to residue validation.
  return /<(?!a\s+(?:href|name)=|\/a>|\/?(?:b|br|i|p|sup)>|\/?(?:dateline|div|font|para|table|td|tr)(?:\s|>))/iu.test(
    opinion,
  )
    ? null
    : opinion;
};

/**
 * HTML parsing does not recurse, so the tree is measured before any walk can
 * recurse through it.
 */
const loadDocument = (budget: TextBudget, html: string) => {
  const tree = loadHtml({
    budget,
    html,
    isDocument: true,
    options: { sourceCodeLocationInfo: true },
  });
  return tree.status === "over-limit"
    ? tree
    : (spendDomNodes(budget, rootOf(tree.$)) ?? tree);
};

// All repairs use source coordinates. Replacements never consume prose.
const opinionMarkup = (published: string) => {
  const edits: { start: number; end: number; value: string }[] = [];
  const ambiguous = new Set<number>();
  const escaped = escapeMarks(published, (at) => {
    const before = published.slice(Math.max(0, at - 64), at);
    const after = published.slice(at, at + 64);
    if (
      /^<[a-z]+\s*\/>/iu.test(after) ||
      (/[■●•]$/u.test(before) && /^<[a-z]{3,}>/iu.test(after))
    ) {
      ambiguous.add(at);
    }
    edits.push({ start: at, end: at + 1, value: "&lt;" });
    return undefined;
  });
  if (ambiguous.size || published.includes("&amp;AMP;")) {
    return "ambiguous";
  }
  if (escaped.status === "unsettled") {
    return null;
  }
  const pattern =
    /(<p\b[^>]*>\s*)(<footnote_body\b[^>]*>\s*<sup\b[^>]*>\s*<a\b[^>]*>[^<]+<\/a>\s*<\/sup>)(?:\s*(<\/p>))?(?=\s*<(?:p|blockquote|div|pre|section|h[1-6]|address|ul|ol|dl|article|aside|footer|header|main|center|table)\b)/giu;
  for (const m of published.matchAll(pattern)) {
    const start = m.index + (m[1]?.length ?? 0);
    edits.push({ start, end: start, value: "</p>" });
    if (m[3]) {
      const end = m.index + m[0].length;
      edits.push({ start: end - 4, end, value: "" });
    }
  }
  return applyEdits(published, edits);
};
const captureRanges = ({
  budget,
  wrapped,
  published,
  text,
  shift,
  excludedElements,
}: {
  budget: TextBudget;
  wrapped: string | null;
  published: string;
  text: string;
  shift: (i: number) => number;
  excludedElements: readonly Element[];
}) => {
  if (!budget.recordRanges || wrapped !== null) {
    return undefined;
  }
  const ranges = new WalkRanges(published, text, 0, shift);
  for (const element of excludedElements) {
    ranges.add(element, { kind: "chrome" });
  }
  return ranges;
};
const normalizeTags = (root: cheerio.Cheerio<ParentNode>) => {
  // The citation conversion places this marked date block before the disposition.
  for (const element of descendants(
    root,
    '.courtcasedochead .caseinfo > span[name="decisiondates"]',
  )) {
    element.name = "decisiondate";
  }
  for (const element of descendants(root, "emphasis[typestyle]")) {
    const style = element.attribs["typestyle"];
    if (style === "it" || style === "bf") {
      element.name = style === "it" ? "em" : "strong";
    }
  }
};
const parseHtml =
  (
    format: CourtListenerHtmlFormat,
    context: "opinion" | "headmatter" = "opinion",
  ) =>
  ({ budget, prefix, rowType, text: published }: FormatInput): FormatParse => {
    if (published.trim() === "") {
      return { status: "unusable", reason: TEXT_CANDIDATE_UNUSABLE.BLANK };
    }
    const markup = opinionMarkup(published);
    if (markup === null || markup === "ambiguous") {
      const stopSelection = markup === "ambiguous";
      return {
        status: "unusable",
        reason: TEXT_CANDIDATE_UNUSABLE.UNSETTLED_MARKUP,
        stopSelection,
      };
    }
    const { text, shift } = markup;
    const outer = loadDocument(budget, text);
    if (outer.status === "over-limit") {
      return outer;
    }

    const wrapped =
      context === "opinion" && text.includes("Return to Decision List")
        ? wrappedOpinion(outer.$)
        : null;
    const inner = wrapped === null ? outer : loadDocument(budget, wrapped);
    if (inner.status === "over-limit") {
      return inner;
    }
    const { $ } = inner;
    const [pageBody] = $("body").toArray();
    if (pageBody === undefined || !hasChildren(pageBody)) {
      return {
        status: "unusable",
        reason: TEXT_CANDIDATE_UNUSABLE.NO_VISIBLE_TEXT,
      };
    }
    const body = pageBody;
    const graphics = graphicsIn(pageBody);
    if (Object.keys(graphics).length > 0) {
      return { status: "requires-assets", graphics };
    }
    const chrome = context === "opinion" ? pageChrome($, pageBody) : null;
    if (chrome?.type === "unclassified") {
      return {
        status: "unusable",
        reason: TEXT_CANDIDATE_UNUSABLE.UNCLASSIFIED_PAGE_CHROME,
      };
    }
    const excludedElements =
      chrome?.type === "classified" ? chrome.excluded : [];
    const excluded = new WeakSet(excludedElements);
    normalizeTags($(body));
    const notes = descendants($(body), "*").filter(
      (element) =>
        isNote(element) &&
        !$(element)
          .parents()
          .toArray()
          .some((parent) => excluded.has(parent)),
    );
    const spanDefects = noteSpanDefects(wrapped ?? text, notes);
    const ranges = captureRanges({
      budget,
      wrapped,
      published,
      text,
      shift,
      excludedElements,
    });
    const preparedNotes = prepareNotes($, notes, ranges);
    const baseVocabulary = vocabularyFor(preparedNotes, captionElements(body));
    const documentVocabulary =
      context === "headmatter"
        ? { ...baseVocabulary, opinion: () => null }
        : baseVocabulary;
    const vocabulary = {
      ...documentVocabulary,
      excluded: (element: Element) => excluded.has(element),
    };
    // Each excluded subtree was checked against its exact signature on the original
    // body, before note preparation. Conservation covers every other visible character.
    const source = sourceTextOf(pageBody, vocabulary);
    for (const element of excludedElements) {
      $(element).remove();
    }
    const backlinkCharacters = preparedNotes.removed;
    const links = publisherLinks($, body);

    const builder = createUnitBuilder({
      ranges,
      rootOpinionPolicy: "single",
      prefix,
      bodyRole: (domType, position) =>
        context === "headmatter"
          ? "front-matter"
          : unitClass(rowType, domType, position).body,
      blockAllowance: blockAllowance(budget),
      boundaries:
        spanDefects === 0 ? noteBoundaries(format, $(body)) : "layout",
    });
    const implicitOpinion =
      context === "opinion" &&
      !descendants($(body), "*").some(
        (element) => vocabulary.opinion(element) !== null,
      );
    if (implicitOpinion) {
      builder.enterOpinion(null);
    }
    const { noteCalls, unknownConstructs } = walkBody({
      scripts: {
        sup: "unwrap-output-unchanged",
        sub: "unwrap-output-unchanged",
      },
      $,
      root: body,
      vocabulary,
      builder,
    });
    if (implicitOpinion) {
      builder.exitOpinion();
    }
    const {
      notes: noteCount,
      overLimit,
      pageAnchors,
      units,
    } = builder.finish();
    if (overLimit) {
      return { status: "over-limit", limit: "BLOCKS" };
    }
    if (units.length === 0) {
      return {
        status: "unusable",
        reason: TEXT_CANDIDATE_UNUSABLE.NO_VISIBLE_TEXT,
      };
    }
    if (!conservesText(source.paragraphs.join(" "), units)) {
      return {
        status: "unusable",
        reason: TEXT_CANDIDATE_UNUSABLE.TEXT_NOT_CONSERVED,
      };
    }
    return {
      status: "parsed",
      text: {
        ...(ranges ? { ranges } : {}),
        units,
        counts: {
          pageAnchors,
          notes: noteCount,
          publisherLinks: links,
          paginationCharacters: source.paginationCharacters,
          backlinkCharacters,
          unknownConstructs,
          noteCalls,
          noteSpanDefects: spanDefects,
        },
        printed: source.printed,
        validationParagraphs: validationParagraphs(source.paragraphs),
      },
    };
  };

/** One entry point per column, named as the column is. */
export const COURTLISTENER_HTML_PARSERS = {
  html_with_citations: parseHtml("html_with_citations"),
  html_lawbox: parseHtml("html_lawbox"),
  html_columbia: parseHtml("html_columbia"),
  html_anon_2020: parseHtml("html_anon_2020"),
  html: parseHtml("html"),
} as const satisfies Record<
  CourtListenerHtmlFormat,
  (input: FormatInput) => FormatParse
>;

/**
 * The cluster's `headmatter`: Harvard front-matter elements set in HTML
 * (`<br>` between them), so it is read as HTML with the same vocabulary.
 * It holds no opinion element; every block is outside the opinions.
 */
export const parseHeadmatter = parseHtml("html", "headmatter");
