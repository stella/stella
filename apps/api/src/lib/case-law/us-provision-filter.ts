/**
 * The key of a United States provision a search is narrowed to.
 *
 * The text is read by the reader the index builder reads decisions with, and
 * the provision is minted by the builder's own step, so a filter asks for the
 * exact key a decision citing that section, or anything printed under the
 * named paragraphs, carries.
 */

import type { ProvisionRef } from "@stll/api-contract/provision-key";
import { cfrAppendixWorkIdentifier } from "@stll/legal-atlas/cfr-appendix";
import { readCfrAppendixCitation } from "@stll/legal-atlas/cfr-appendix-citations";
import type { SupportedProvisionJurisdiction } from "@stll/legal-atlas/provision-key";
import { isConcurrentUsCodeSection } from "@stll/legal-atlas/us-code-citations";

import {
  provisionKey,
  provisionKeysOfLinks,
} from "@/api/lib/case-law/provision-keys";
import {
  appendixTermOf,
  usProvisionOf,
} from "@/api/lib/case-law/us-provision-keys";
import {
  readSingleUsProvision,
  type SingleUsProvisionRefusal,
} from "@/api/lib/case-law/us-single-provision";

/** Why a text names no one provision a search can be narrowed to. */
export type UsProvisionRefusalReason =
  | SingleUsProvisionRefusal
  /** A section of the Code of Federal Regulations. */
  | "regulation"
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
  const appendix = readCfrAppendixCitation(text);
  if (appendix.type === "appendix") {
    const term = appendixTermOf(cfrAppendixWorkIdentifier(appendix.target));
    return term === null ? refused("too_deep") : { type: "resolved", ...term };
  }
  const read = readSingleUsProvision(text);
  if (read.type === "refused") {
    return refused(read.reason);
  }
  if (read.citation.work.code === "cfr") {
    return refused("regulation");
  }
  if (isConcurrentUsCodeSection(read.citation.work)) {
    return refused("printed_twice");
  }
  const provision = usProvisionOf(read.citation);
  if (provision === null) {
    return refused("no_section");
  }
  const key = provisionKey(provision.workIdentifier, provision.anchor);
  return provisionKeysOfLinks([provision]).keys.includes(key)
    ? { type: "resolved", provision, key }
    : refused("too_deep");
};
