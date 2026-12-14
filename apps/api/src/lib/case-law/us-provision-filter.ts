/**
 * The key of a United States provision a search is narrowed to.
 *
 * The text is read by the reader the index builder reads decisions with, and
 * the provision is minted by the builder's own step, so a filter asks for the
 * exact key a decision citing that section, or anything printed under the
 * named paragraphs, carries.
 */

import type { ProvisionRef } from "@stll/api-contract/provision-key";
import type { SupportedProvisionJurisdiction } from "@stll/legal-atlas/provision-key";
import {
  isConcurrentUsCodeSection,
  readUsCodeCitations,
} from "@stll/legal-atlas/us-code-citations";
import { US_CODE_SECTION_LIST } from "@stll/legal-atlas/us-code-section-list";

import {
  provisionKey,
  provisionKeysOfLinks,
} from "@/api/lib/case-law/provision-keys";
import { usProvisionOf } from "@/api/lib/case-law/us-provision-keys";

/** Why a text names no one provision a search can be narrowed to. */
export type UsProvisionRefusalReason =
  /** Nothing in it reads as a section of the Code. */
  | "no_section"
  /** A section of the Code of Federal Regulations. */
  | "regulation"
  /** A span of sections or paragraphs, `et seq.` among them. */
  | "range"
  | "several_provisions"
  /** Words, paragraphs or a year the reader does not take into the citation. */
  | "unread_text"
  /** The Code prints two sections under this number. */
  | "printed_twice"
  /** More levels than any key holds. */
  | "too_deep";

export type UsProvisionFilterRead =
  | {
      type: "resolved";
      provision: ProvisionRef<SupportedProvisionJurisdiction>;
      key: string;
    }
  | { type: "refused"; reason: UsProvisionRefusalReason };

const refused = (reason: UsProvisionRefusalReason): UsProvisionFilterRead => ({
  type: "refused",
  reason,
});

/**
 * `42 U.S.C. § 2000e-2(a)(1)` as the one provision it names and its index
 * key. Anything that could be read as more, less or other than one section
 * and path is refused, so a filter never asks for a provision the text does
 * not name.
 */
export const readUsProvisionFilter = (text: string): UsProvisionFilterRead => {
  const { citations, ranges, unproven, undecided } = readUsCodeCitations(
    text,
    US_CODE_SECTION_LIST,
  );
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
  if (citation.work.code === "cfr") {
    return refused("regulation");
  }
  if (isConcurrentUsCodeSection(citation.work)) {
    return refused("printed_twice");
  }
  const provision = usProvisionOf(citation);
  if (provision === null) {
    return refused("no_section");
  }
  const key = provisionKey(provision.workIdentifier, provision.anchor);
  return provisionKeysOfLinks([provision]).keys.includes(key)
    ? { type: "resolved", provision, key }
    : refused("too_deep");
};
