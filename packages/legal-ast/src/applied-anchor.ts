/**
 * The type a statute lookup takes in place of a string. A consolidation can
 * print one provision in several wordings, so a number names a text only with
 * a day; `provision-wording.ts` settles the two. This module is not exported
 * from the package: outside it, an anchor comes from the resolver or from a
 * block that prints it (`printedAnchor`).
 */

import * as v from "valibot";

const appliedAnchorSchema = v.pipe(v.string(), v.brand("AppliedAnchor"));

export type AppliedAnchor = v.InferOutput<typeof appliedAnchorSchema>;

/** For the resolver and the block walks of this package alone. */
export const settledAnchor = (anchorId: string): AppliedAnchor =>
  v.parse(appliedAnchorSchema, anchorId);
