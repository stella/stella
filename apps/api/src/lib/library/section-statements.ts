import type { LawDay } from "./book-front-matter";
import type { MarkdownTextSpan, StatedLink } from "./markdown-book";

/** Whose provisions a section's headings and bare references mean. */
export type SectionActScope =
  /** The act of the edition. */
  | { type: "edition" }
  /** The act the section's own file comments on. */
  | { type: "act"; eli: string }
  /** The file names an act that cannot be told: a guess could be wrong. */
  | { type: "none" };

/** What the author of a file states that decides how a section is linked. */
export type SectionStatements = {
  /** The links to the law in the section and its notes. */
  links: StatedLink[];
  /** Text set as code, in which nothing is a citation. */
  codeSpans: MarkdownTextSpan[];
  lawDay: LawDay["type"];
  actScope: SectionActScope;
};

/** For a format in which an author cannot state any of it. */
export const nothingStated = (): SectionStatements => ({
  links: [],
  codeSpans: [],
  lawDay: "not_stated",
  actScope: { type: "edition" },
});
