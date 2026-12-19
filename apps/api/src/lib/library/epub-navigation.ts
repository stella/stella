import { Result } from "better-result";

import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { loadWithAllocationBudget } from "@stll/html/bounded";
import { type AnyNode, hasChildren, isText } from "@stll/html/nodes";

import {
  EbookError,
  type EpubNavigationReference,
  epubPackagePath,
} from "@/api/lib/files/epub-document";

import type { BookHeading } from "./book-sections";

const MAX_DOM_ALLOCATIONS = 500_000;
const MAX_DEPTH = 96;

// Inline extraction walks nested emphasis recursively. Bound that walk
// independently of the archive's byte and entry budgets.
const prepareMarkup = (node: AnyNode, depth: number): boolean => {
  if (depth > MAX_DEPTH) {
    return false;
  }
  if (isText(node)) {
    node.data = node.data.replace(/[\t\n\r ]+/gu, " ");
  }
  return (
    !hasChildren(node) ||
    node.children.every((child) => prepareMarkup(child, depth + 1))
  );
};

export const loadEpubHtml = (html: string) => {
  const document = loadWithAllocationBudget(html, MAX_DOM_ALLOCATIONS);
  if (document.isErr()) {
    return document;
  }
  const root = document.value.root().get(0);
  if (!root || !prepareMarkup(root, 0)) {
    return Result.err(
      new EbookError({
        message: "EPUB markup exceeds the reader's nesting limit",
      }),
    );
  }
  return document;
};

export type EpubNavigation = Map<string, Map<string, BookHeading>>;

const LEVELS = [1, 2, 3, 4, 5, 6] as const;

export const readEpubNavigation = (
  html: string,
  { path, kind }: EpubNavigationReference,
  chapters: ReadonlySet<string>,
) => {
  const loaded = loadEpubHtml(html);
  if (loaded.isErr()) {
    return loaded;
  }
  const $ = loaded.value;
  const links: EpubNavigation = new Map();
  const nav =
    kind === "nav"
      ? $("nav")
          .filter(
            (_, el) =>
              ($(el).attr("epub:type") ?? "").split(/\s+/u).includes("toc") ||
              $(el).attr("role") === "doc-toc",
          )
          .first()
      : $("navmap").first();
  nav.find(kind === "nav" ? "a[href]" : "navpoint").each((_, el) => {
    const node = $(el);
    const href =
      kind === "nav"
        ? node.attr("href")
        : node.children("content").first().attr("src");
    if (!href) {
      return;
    }
    const target = href.startsWith("#") ? path : epubPackagePath(path, href);
    if (target === null || !chapters.has(target)) {
      return;
    }
    const fragment = Result.try(() =>
      decodeURIComponent(href.split("#", 2).at(1) ?? ""),
    );
    if (fragment.isErr()) {
      return;
    }
    const id = fragment.value;
    const title = visibleHtmlText(
      kind === "nav" ? node : node.children("navlabel").first(),
    )
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 512);
    if (!title) {
      return;
    }
    const depth =
      kind === "nav"
        ? Math.max(0, node.parents("ol").length - 1)
        : node.parents("navpoint").length;
    const targets = links.get(target) ?? new Map<string, BookHeading>();
    if (!targets.has(id)) {
      targets.set(id, { title, level: LEVELS.at(depth) ?? 6 });
    }
    links.set(target, targets);
  });
  return Result.ok(links);
};
