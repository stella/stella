import { Result } from "better-result";

import { isTag, isText } from "@stll/html/nodes";
import type { AnyNode, Element } from "@stll/html/nodes";

import { isRecord } from "@/api/lib/type-guards";

/** What a page says about itself, read before any content is chosen. */
export type PageMetadata = {
  title: string | undefined;
  canonicalUrl: string | undefined;
  publishedAt: string | undefined;
  language: string | undefined;
  description: string | undefined;
  /** The longest `articleBody` the page's JSON-LD states, as plain text. */
  structuredArticleBody: string | undefined;
};

const TITLE_MAX_CHARS = 300;
const DATE_MAX_CHARS = 64;
const DESCRIPTION_MAX_CHARS = 2000;
const JSON_LD_MAX_DEPTH = 8;
const JSON_LD_MAX_NODES = 5000;
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/iu;

const PUBLISHED_META_KEYS: ReadonlySet<string> = new Set([
  "article:published_time",
  "datepublished",
  "date",
  "dc.date",
  "dc.date.issued",
  "dcterms.date",
  "dcterms.issued",
  "citation_date",
  "citation_publication_date",
  "publication_date",
  "pubdate",
]);

const parseJson = (text: string): unknown => JSON.parse(text);

const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim();

const bounded = (text: string, max: number): string | undefined => {
  const value = collapse(text);
  return value === "" ? undefined : value.slice(0, max);
};

const JSON_LD_TYPE = "application/ld+json";

/** Whether a `<script>` `type` attribute marks the script as JSON-LD data. */
export const isJsonLdType = (type: string | null | undefined): boolean =>
  (type ?? "").trim().toLowerCase() === JSON_LD_TYPE;

const textOf = (node: AnyNode): string => {
  if (isText(node)) {
    return node.data;
  }
  if (isTag(node)) {
    return node.children.map(textOf).join("");
  }
  return "";
};

const httpUrl = (href: string, base: string): string | undefined => {
  const url = URL.parse(href.trim(), base);
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) {
    return undefined;
  }
  return url.href;
};

const normalizeLanguage = (value: string | undefined): string | undefined => {
  const tag = value?.trim().replaceAll("_", "-");
  return tag !== undefined && LANGUAGE_TAG.test(tag) ? tag : undefined;
};

type JsonLdFacts = {
  articleBodies: string[];
  datePublished: string | undefined;
};

/** Walks parsed JSON-LD for the facts a reader needs, bounded in depth and size. */
const readJsonLd = (value: unknown, facts: JsonLdFacts): void => {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let visited = 0;
  for (
    let next = pending.pop();
    next !== undefined && visited < JSON_LD_MAX_NODES;
    next = pending.pop()
  ) {
    visited += 1;
    if (next.depth > JSON_LD_MAX_DEPTH) {
      continue;
    }
    if (Array.isArray(next.value)) {
      for (const item of next.value.toReversed()) {
        pending.push({ value: item, depth: next.depth + 1 });
      }
      continue;
    }
    if (!isRecord(next.value)) {
      continue;
    }
    const { articleBody, datePublished } = next.value;
    if (typeof articleBody === "string") {
      facts.articleBodies.push(articleBody);
    }
    if (
      typeof datePublished === "string" &&
      facts.datePublished === undefined
    ) {
      facts.datePublished = datePublished;
    }
    for (const child of Object.values(next.value).toReversed()) {
      if (typeof child === "object" && child !== null) {
        pending.push({ value: child, depth: next.depth + 1 });
      }
    }
  }
};

type MetadataScan = {
  ogTitle?: string;
  titleText?: string;
  firstHeading?: string;
  canonical?: string;
  ogUrl?: string;
  published?: string;
  timeDatetime?: string;
  htmlLang?: string;
  contentLanguage?: string;
  ogLocale?: string;
  ogDescription?: string;
  metaDescription?: string;
};

const readMeta = (el: Element, scan: MetadataScan): void => {
  const key = (
    el.attribs["property"] ??
    el.attribs["name"] ??
    el.attribs["itemprop"] ??
    el.attribs["http-equiv"] ??
    ""
  ).toLowerCase();
  const content = el.attribs["content"];
  if (content === undefined || content.trim() === "") {
    return;
  }
  if (key === "og:title") {
    scan.ogTitle ??= content;
  } else if (key === "og:url") {
    scan.ogUrl ??= content;
  } else if (key === "og:description") {
    scan.ogDescription ??= content;
  } else if (key === "description") {
    scan.metaDescription ??= content;
  } else if (key === "og:locale") {
    scan.ogLocale ??= content;
  } else if (key === "content-language") {
    scan.contentLanguage ??= content;
  } else if (PUBLISHED_META_KEYS.has(key)) {
    scan.published ??= content;
  }
};

const SCAN = { descend: "descend", skipChildren: "skip_children" } as const;
type ScanStep = (typeof SCAN)[keyof typeof SCAN];

/** Reads what one element says about the page; its children come next unless skipped. */
const scanElement = (
  node: Element,
  scan: MetadataScan,
  jsonLd: JsonLdFacts,
): ScanStep => {
  switch (node.tagName.toLowerCase()) {
    case "html": {
      const lang = node.attribs["lang"] ?? node.attribs["xml:lang"];
      if (lang !== undefined) {
        scan.htmlLang ??= lang;
      }
      return SCAN.descend;
    }
    case "title":
      scan.titleText ??= textOf(node);
      return SCAN.skipChildren;
    case "meta":
      readMeta(node, scan);
      return SCAN.skipChildren;
    case "link": {
      const rel = (node.attribs["rel"] ?? "").toLowerCase().split(/\s+/u);
      const href = node.attribs["href"];
      if (rel.includes("canonical") && href !== undefined) {
        scan.canonical ??= href;
      }
      return SCAN.skipChildren;
    }
    case "script":
      if (isJsonLdType(node.attribs["type"])) {
        const parsed = Result.try(() => parseJson(textOf(node)));
        if (Result.isOk(parsed)) {
          readJsonLd(parsed.value, jsonLd);
        }
      }
      return SCAN.skipChildren;
    case "style":
    case "template":
    case "noscript":
      return SCAN.skipChildren;
    case "h1":
      scan.firstHeading ??= textOf(node);
      return SCAN.descend;
    case "time": {
      const datetime = node.attribs["datetime"];
      if (datetime !== undefined && node.attribs["pubdate"] !== undefined) {
        scan.timeDatetime ??= datetime;
      }
      return SCAN.descend;
    }
    default:
      return SCAN.descend;
  }
};

const longestArticleBody = (bodies: readonly string[]): string | undefined => {
  let longest: string | undefined;
  for (const raw of bodies) {
    const body = raw.trim();
    if (body !== "" && body.length > (longest?.length ?? 0)) {
      longest = body;
    }
  }
  return longest;
};

/**
 * Reads title, canonical URL, publication date, language, description and
 * JSON-LD article text from the whole document. Script and head content is
 * read here only; content selection never sees it.
 */
export const readPageMetadata = (
  roots: readonly AnyNode[],
  pageUrl: string,
): PageMetadata => {
  const scan: MetadataScan = {};
  const jsonLd: JsonLdFacts = { articleBodies: [], datePublished: undefined };
  const pending = roots.toReversed();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!isTag(node)) {
      continue;
    }
    if (scanElement(node, scan, jsonLd) === SCAN.skipChildren) {
      continue;
    }
    for (const child of node.children.toReversed()) {
      pending.push(child);
    }
  }

  const canonicalHref = scan.canonical ?? scan.ogUrl;
  const structuredArticleBody = longestArticleBody(jsonLd.articleBodies);
  const published = scan.published ?? jsonLd.datePublished ?? scan.timeDatetime;
  const description = scan.ogDescription ?? scan.metaDescription;
  return {
    title: bounded(
      scan.ogTitle ?? scan.titleText ?? scan.firstHeading ?? "",
      TITLE_MAX_CHARS,
    ),
    canonicalUrl:
      canonicalHref === undefined ? undefined : httpUrl(canonicalHref, pageUrl),
    publishedAt:
      published === undefined ? undefined : bounded(published, DATE_MAX_CHARS),
    language: normalizeLanguage(
      scan.htmlLang ?? scan.contentLanguage ?? scan.ogLocale,
    ),
    description:
      description === undefined
        ? undefined
        : bounded(description, DESCRIPTION_MAX_CHARS),
    structuredArticleBody,
  };
};
