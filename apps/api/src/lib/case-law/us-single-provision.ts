/**
 * The one United States provision a written citation names, or why it names
 * none. A search filter and the citation resolver both answer for exactly the
 * provision asked for, so anything that could be read as more, less or other
 * than one section and path is refused. The Code prints a few sections twice
 * under one number; each caller says what such a number means to it.
 */

import {
  type LocatedUsCodeCitation,
  readUsCodeCitations,
} from "@stll/legal-atlas/us-code-citations";

/** Why a text names no one provision. */
export type SingleUsProvisionRefusal =
  /** Nothing in it reads as a section of either code. */
  | "no_section"
  /** A span of sections or paragraphs, `et seq.` among them. */
  | "range"
  | "several_provisions"
  /** Words, paragraphs or a year the reader does not take into the citation. */
  | "unread_text";

type SingleUsProvisionRead =
  | { type: "single"; citation: LocatedUsCodeCitation }
  | { type: "refused"; reason: SingleUsProvisionRefusal };

const refused = (reason: SingleUsProvisionRefusal): SingleUsProvisionRead => ({
  type: "refused",
  reason,
});

export const readSingleUsProvision = (text: string): SingleUsProvisionRead => {
  const { citations, ranges, unproven, undecided } = readUsCodeCitations(text);
  const [citation, ...others] = citations;
  if (citation === undefined) {
    return refused("no_section");
  }
  if (ranges > 0 || citation.openEnded) {
    return refused("range");
  }
  if (others.length > 0 || unproven > 0 || undecided > 0) {
    return refused("several_provisions");
  }
  const before = text.slice(0, citation.start).trim();
  const after = text.slice(citation.end).trim();
  if (before !== "" || (after !== "" && after !== ".")) {
    return refused("unread_text");
  }
  return { type: "single", citation };
};
