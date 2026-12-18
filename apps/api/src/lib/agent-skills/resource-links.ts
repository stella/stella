import { Result } from "better-result";
import { fromMarkdown, type Handle } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import nodePath from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import { SKILL_FILE_NAME } from "@stll/skills/format";

/** The complete old-to-new path map, including files staying in place. */
type ResourceLocations = ReadonlyMap<string, string>;

const rewriteTarget = (
  raw: string,
  source: string,
  paths: ResourceLocations,
  code: boolean,
): string => {
  const end = code ? -1 : raw.search(/[?#]/u);
  const target = end < 0 ? raw : raw.slice(0, end);
  if (!target || target.startsWith("/") || target.includes(":")) {
    return raw;
  }
  const decoded = code
    ? Result.ok(target)
    : Result.try(() => decodeURIComponent(target));
  if (decoded.isErr()) {
    return raw;
  }
  // Skill code spans conventionally name a file from the package root.
  if (code && paths.has(decoded.value)) {
    return paths.get(decoded.value) ?? raw;
  }
  const from = nodePath.posix.dirname(source);
  const old = nodePath.posix.join(from, decoded.value);
  const dest = paths.get(old);
  if (!dest) {
    return raw;
  }
  const to = nodePath.posix.dirname(paths.get(source) ?? source);
  const relative = repoRelativePath(
    nodePath.posix.join("/", to),
    nodePath.posix.join("/", dest),
    nodePath.posix,
  );
  if (
    relative ===
    repoRelativePath(
      nodePath.posix.join("/", from),
      nodePath.posix.join("/", old),
      nodePath.posix,
    )
  ) {
    return raw;
  }
  if (code) {
    return relative;
  }
  const encoded = relative
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replaceAll("(", "%28").replaceAll(")", "%29"),
    )
    .join("/");
  return encoded + raw.slice(target.length);
};

/** Edit only the source spans of resolved destinations, preserving all other Markdown. */
export const rewriteResourceLinks = (
  content: string,
  source: string,
  paths: ResourceLocations,
): string => {
  if (
    (source !== SKILL_FILE_NAME && !/\.(?:md|markdown|txt)$/iu.test(source)) ||
    (!content.includes("]") && !content.includes("`"))
  ) {
    return content;
  }
  const edits: { start: number; end: number; text: string }[] = [];
  // The parser supplies both decoded text and exact source offsets, even for
  // a linked image whose two destinations have identical or escaped text.
  const destination: Handle = function (token) {
    const url = this.resume();
    const text = rewriteTarget(url, source, paths, false);
    if (text !== url) {
      edits.push({ start: token.start.offset, end: token.end.offset, text });
    }
  };
  const tree = fromMarkdown(content, {
    extensions: [gfm()],
    mdastExtensions: [
      gfmFromMarkdown(),
      {
        exit: {
          resourceDestinationString: destination,
          definitionDestinationString: destination,
        },
      },
    ],
  });
  const nodes = tree.children.toReversed();
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    if ("children" in node) {
      nodes.push(...node.children.toReversed());
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) {
      continue;
    }
    if (node.type === "inlineCode") {
      const replacement = rewriteTarget(node.value, source, paths, true);
      if (replacement !== node.value) {
        const fence = "`".repeat(
          Math.max(
            1,
            ...Array.from(
              replacement.matchAll(/`+/gu),
              (match) => match[0].length + 1,
            ),
          ),
        );
        const padded = replacement.startsWith("`") || replacement.endsWith("`");
        edits.push({
          start,
          end,
          text: padded
            ? `${fence} ${replacement} ${fence}`
            : `${fence}${replacement}${fence}`,
        });
      }
    }
  }
  let cursor = 0;
  const parts: string[] = [];
  for (const edit of edits.toSorted((a, b) => a.start - b.start)) {
    parts.push(content.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  parts.push(content.slice(cursor));
  return parts.join("");
};
