import { isValidElement } from "react";
import type { ReactNode } from "react";

import { BidiText } from "./bidi-text";

/** Whether an element renders one `bdi` and nothing beside it. */
const rendersLoneBdi = (children: ReactNode): boolean => {
  if (!isValidElement(children)) {
    return false;
  }
  const { type } = children;
  return (
    type === "bdi" ||
    type === BidiText ||
    (typeof type === "function" && "rendersLoneBdi" in type)
  );
};

/**
 * Marks a box that holds one value, so theme.css can let its `bdi` set the
 * direction of the line it is cut in. CSS cannot tell that `bdi` from one
 * inside a sentence, which must stay isolated: `:only-child` ignores text.
 */
export const truncatedValueProps = (children: ReactNode) => ({
  "data-lone-value": rendersLoneBdi(children) ? "" : undefined,
});
