import { describe, expect, it } from "bun:test";

import {
  splitFrontmatter,
  toEditorMarkdown,
  toStoredMarkdown,
} from "@/components/skill-body-markdown";

describe("skill body markdown boundary", () => {
  it("strips frontmatter for the editor and re-prepends it verbatim on save", () => {
    const raw = "---\nname: x\ndescription: y\n---\n\n# Title\n\nBody.";
    const editor = toEditorMarkdown(raw);
    expect(editor).toBe("# Title\n\nBody.");
    expect(toStoredMarkdown(editor, raw)).toBe(raw);
  });

  it("leaves a body without frontmatter untouched at the boundary", () => {
    const raw = "# Title\n\nBody.";
    expect(splitFrontmatter(raw).frontmatter).toBe("");
    expect(toEditorMarkdown(raw)).toBe(raw);
    expect(toStoredMarkdown(raw, raw)).toBe(raw);
  });

  it("passes guide comments through untouched in both directions", () => {
    const raw = "<!-- guide: do the\nthing -->\n\n# Title";
    const editor = toEditorMarkdown(raw);
    expect(editor).toBe(raw);
    expect(toStoredMarkdown(editor, raw)).toBe(raw);
  });

  it("stores an edited text with LF line ends", () => {
    const raw = "---\r\nname: x\r\n---\r\n\r\n# Title\r\n";
    expect(toStoredMarkdown(`${toEditorMarkdown(raw)}More.\n`, raw)).toBe(
      "---\nname: x\n---\n\n# Title\nMore.\n",
    );
  });

  it.each([
    ["a rule at the start and one later", "---\n\n# Intro\n\n---\n\n# Two\n"],
    ["a rule directly above prose", "---\nIntro\n\n---\n\nTwo\n"],
    ["no closing line", "---\nname: x\n---foo\n# Title\n"],
    ["a longer line of dashes", "---\nname: x\n----\n# Title\n"],
  ])("keeps the whole text as content: %s", (_, raw) => {
    expect(splitFrontmatter(raw)).toEqual({ frontmatter: "", content: raw });
  });

  it("closes the metadata only at a line of its own", () => {
    const metadata = "---\n# Written by hand\nname: x---\nnote: |\n  a\n---\n";
    expect(splitFrontmatter(`${metadata}# Title`)).toEqual({
      frontmatter: metadata,
      content: "# Title",
    });
    expect(splitFrontmatter("---\nname: x\n---")).toEqual({
      frontmatter: "---\nname: x\n---",
      content: "",
    });
  });

  const PIECES = ["---", "---foo", "----", "", "name: x", "# Title", "Body."];
  it("stores an unchanged text byte for byte", () => {
    for (const lineEnd of ["\n", "\r\n"]) {
      for (const first of PIECES) {
        for (const second of PIECES) {
          for (const third of PIECES) {
            const raw = ["---", first, second, third, "End"].join(lineEnd);
            expect(toStoredMarkdown(toEditorMarkdown(raw), raw)).toBe(raw);
            const { content, frontmatter } = splitFrontmatter(raw);
            expect(`${frontmatter}${content}`).toBe(
              raw.replaceAll("\r\n", "\n"),
            );
          }
        }
      }
    }
  });

  it("keeps an unterminated frontmatter fence as content", () => {
    const raw = "---\nname: x\n# Title";
    expect(splitFrontmatter(raw)).toEqual({ frontmatter: "", content: raw });
  });
});
