import { scrollReaderToBlock } from "@stll/decision-reader/reader-landing";

import { revealEnclosingDisclosures } from "@/lib/platform/reveal-disclosures";

/**
 * Lands the reader on a block, first unfolding whatever part of the document
 * holds it: a folded block has a place but nothing to see there.
 */
export const showReaderBlock = (block: Element, viewport: HTMLElement) => {
  revealEnclosingDisclosures(block);
  scrollReaderToBlock(block, viewport);
};
