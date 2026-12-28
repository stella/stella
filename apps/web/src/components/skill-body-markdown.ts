// Boundary between a stored SKILL.md and what the markdown editor edits. The
// YAML frontmatter is metadata edited via the form fields, so it is split off
// before editing and re-prepended verbatim on save. Everything else, including
// `<!-- guide: … -->` coaching comments, is edited as-is: the hybrid editor
// shows HTML comments in place, so no lossy rewrite is needed.

import { markdownFrontmatterEnd } from "@stll/skills/frontmatter-fence";

type SplitBody = {
  /** Frontmatter block including the closing `---` and trailing newline, or "". */
  frontmatter: string;
  /** Everything after the frontmatter (the editable content). */
  content: string;
};

export const splitFrontmatter = (raw: string): SplitBody => {
  // Normalize CRLF so the fence detection works for files authored on Windows.
  // The editor emits LF, so an edited text is stored back in that form.
  const lf = raw.replaceAll("\r\n", "\n");
  const end = markdownFrontmatterEnd(lf);
  if (end === null) {
    return { frontmatter: "", content: lf };
  }
  // Include the closing fence line and the blank line after it, when present.
  let cut = end;
  if (lf[cut] === "\n") {
    cut += 1;
  }
  if (lf[cut] === "\n") {
    cut += 1;
  }
  return { frontmatter: lf.slice(0, cut), content: lf.slice(cut) };
};

/** Stored markdown → what the editor opens and a page shows: no frontmatter. */
export const toEditorMarkdown = (raw: string): string =>
  splitFrontmatter(raw).content;

/**
 * Editor markdown → stored markdown: original frontmatter re-prepended. It is
 * preserved verbatim because the authoritative metadata lives in DB columns
 * (edited via the form fields), not in the body. An unchanged text stays as it
 * is stored, line ends included.
 */
export const toStoredMarkdown = (
  editorMarkdown: string,
  raw: string,
): string => {
  const { content, frontmatter } = splitFrontmatter(raw);
  return editorMarkdown === content ? raw : `${frontmatter}${editorMarkdown}`;
};
