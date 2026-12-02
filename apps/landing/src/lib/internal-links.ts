// Resolves the links a built page emits against the files the build wrote.
//
// A page is served from `<path>/index.html`, so its URL is `<path>/`; the
// slashless form only reaches it through a redirect, and crawlers that saw it
// before the redirect existed keep their old verdict for months. The sitemap
// is generated from the same routes, so a link that resolves to a built file
// is also a link to a URL the sitemap declares.

export type LinkIssue =
  | { type: "missing-trailing-slash"; page: string; href: string }
  | { type: "not-built"; page: string; href: string };

const TAG = /<(a|link)\s[^>]*>/gu;
const HREF = /\shref="([^"]*)"/u;
const REL = /\srel="([^"]*)"/u;

/** `<link>` relations that name a page URL rather than a resource to load. */
const PAGE_RELATIONS = new Set(["alternate", "canonical"]);

/** Every page-addressing href in a built HTML document, entity-decoded. */
export const extractPageHrefs = (html: string): string[] => {
  const hrefs: string[] = [];
  for (const [tag, name] of html.matchAll(TAG)) {
    const href = HREF.exec(tag)?.[1];
    if (href === undefined) {
      continue;
    }
    if (name === "link" && !PAGE_RELATIONS.has(REL.exec(tag)?.[1] ?? "")) {
      continue;
    }
    hrefs.push(href.replaceAll("&amp;", "&"));
  }
  return hrefs;
};

/**
 * Absolute same-site URLs in a shipped text file (`llms.txt`, `index.md`).
 * These carry no markup, so a URL ends at whitespace, a Markdown or angle
 * delimiter, or trailing sentence punctuation.
 */
export const extractSiteUrls = (text: string, site: URL): string[] => {
  const origin = site.origin.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  const pattern = new RegExp(
    `${origin}(?:/(?:[^\\s()<>[\\]"'\`]*[^\\s()<>[\\]"'\`.,;:])?)?`,
    "gu",
  );
  return Array.from(text.matchAll(pattern), ([url]) => url);
};

/** The URL a built file answers at: `a/index.html` is `/a/`. */
export const pageUrlPath = (file: string): string =>
  `/${file}`.replace(/(^|\/)index\.html$/u, "$1");

/** How a same-site path resolves against the files the build wrote. */
export type BuiltPathResolution =
  "built" | "missing-trailing-slash" | "not-built";

/** `pathname` is decoded and starts with `/`. */
export const resolveBuiltPath = (
  files: ReadonlySet<string>,
  pathname: string,
): BuiltPathResolution => {
  const path = pathname.slice(1);
  if (path.endsWith("/") || path === "") {
    return files.has(`${path}index.html`) ? "built" : "not-built";
  }
  if (files.has(`${path}/index.html`)) {
    return "missing-trailing-slash";
  }
  return files.has(path) ? "built" : "not-built";
};

type FindLinkIssuesOptions = {
  site: URL;
  /** Every file in the build output, relative to its root, `/`-separated. */
  files: ReadonlySet<string>;
  /** Built HTML, Markdown, and text files mapped to their contents. */
  documents: ReadonlyMap<string, string>;
};

export const findLinkIssues = ({
  site,
  files,
  documents,
}: FindLinkIssuesOptions): LinkIssue[] => {
  const issues: LinkIssue[] = [];
  for (const [file, contents] of documents) {
    const page = pageUrlPath(file);
    const base = new URL(page, site);
    const hrefs = file.endsWith(".html")
      ? extractPageHrefs(contents)
      : extractSiteUrls(contents, site);
    for (const href of hrefs) {
      const target = new URL(href, base);
      if (target.origin !== site.origin) {
        continue;
      }
      const resolution = resolveBuiltPath(
        files,
        decodeURIComponent(target.pathname),
      );
      if (resolution !== "built") {
        issues.push({ type: resolution, page, href });
      }
    }
  }
  return issues;
};
