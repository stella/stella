import { panic } from "better-result";

import { htmlTreeAdapter, load } from "@stll/html";
import { hasChildren, isTag, isText, type ParentNode } from "@stll/html/nodes";

const REMOVE_ENTIRELY = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "textarea",
]);

const HREF_BASE = "https://placeholder.invalid";

type HtmlSanitizerOptions = {
  allowedTags: ReadonlySet<string>;
  allowedAttrs: Record<string, ReadonlySet<string>>;
  allowedHrefSchemes: ReadonlySet<string>;
  /** An href kept as written without the scheme check, such as an in-app link. */
  isAllowedLocalHref?: (href: string) => boolean;
};

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const TEXT_ONLY = new Set([
  "noscript",
  "noembed",
  "noframes",
  "plaintext",
  "title",
  "xmp",
]);
// Downstream Markdown rendering descends recursively. Keep deeper words
// at the last supported level, without adding more formatting.
const MAX_FORMATTING_DEPTH = 128;

type Frame = {
  source: ParentNode["children"];
  target: ParentNode;
  depth: number;
  textOnly: boolean;
  index: number;
};

export const createHtmlSanitizer = ({
  allowedTags,
  allowedAttrs,
  allowedHrefSchemes,
  isAllowedLocalHref,
}: HtmlSanitizerOptions) => {
  const allowsHref = (href: string) =>
    isAllowedLocalHref?.(href) ||
    (URL.canParse(href, HREF_BASE) &&
      allowedHrefSchemes.has(new URL(href, HREF_BASE).protocol));

  const tree = (html: string) => {
    const $ = load(html, undefined, false);
    const root = $.root().get(0) ?? panic("A parsed fragment has a root");
    const stack: Frame[] = [
      {
        source: root.children,
        target: root,
        depth: 0,
        textOnly: false,
        index: 0,
      },
    ];
    root.children = [];
    while (true) {
      const frame = stack.at(-1);
      if (!frame) {
        break;
      }
      const node = frame.source.at(frame.index++);
      if (!node) {
        stack.pop();
        continue;
      }
      if (isText(node)) {
        // A parser drops one newline right after <pre>; write the one it will drop.
        const dropped =
          isTag(frame.target) &&
          frame.target.name === "pre" &&
          frame.target.children.length === 0 &&
          node.data.startsWith("\n");
        htmlTreeAdapter.insertText(
          frame.target,
          dropped ? `\n${node.data}` : node.data,
        );
        continue;
      }
      if (!hasChildren(node)) {
        continue;
      }

      let { target, depth, textOnly } = frame;
      if (isTag(node)) {
        const tag = node.name;
        if (REMOVE_ENTIRELY.has(tag)) {
          continue;
        }
        textOnly ||= node.namespace !== HTML_NAMESPACE || TEXT_ONLY.has(tag);
        if (!textOnly && depth < MAX_FORMATTING_DEPTH && allowedTags.has(tag)) {
          const attrs = htmlTreeAdapter
            .getAttrList(node)
            .filter(
              ({ name, value }) =>
                allowedAttrs[tag]?.has(name) &&
                (name !== "href" || allowsHref(value)),
            );
          const element = htmlTreeAdapter.createElement(
            tag,
            htmlTreeAdapter.getNamespaceURI(node),
            attrs,
          );
          htmlTreeAdapter.appendChild(target, element);
          target = element;
          depth++;
        }
      }
      stack.push({ source: node.children, target, depth, textOnly, index: 0 });
    }
    return $;
  };

  return Object.assign((html: string) => tree(html).html(), { tree });
};
