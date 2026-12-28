const FENCE = "\n---";

/** A line that opens a YAML mapping, after any comments above it. */
const MAPPING_START =
  /^(?:#[^\n]*\n)*(?:[\w.-]+|"[^"\n]*"|'[^'\n]*')[ \t]*:(?:[ \t\n]|$)/u;

/**
 * Where the frontmatter of a text with LF line ends stops: the end of its
 * closing `---`, which has a line of its own. Null without such a line.
 */
export const frontmatterEnd = (text: string): number | null => {
  if (!text.startsWith("---\n")) {
    return null;
  }
  const line = text.indexOf(`${FENCE}\n`, "---\n".length);
  if (line !== -1) {
    return line + FENCE.length;
  }
  return text.length > "---".length + FENCE.length && text.endsWith(FENCE)
    ? text.length
    : null;
};

/**
 * The same for a text that need not be a skill file: its first `---` may be a
 * horizontal rule, which no metadata follows.
 */
export const markdownFrontmatterEnd = (text: string): number | null =>
  MAPPING_START.test(text.slice("---\n".length)) ? frontmatterEnd(text) : null;
