import { isValidElement } from "react";
import type { ReactNode } from "react";

/**
 * Whether an element renders one `bdi` and nothing beside it. A component says
 * so itself (`rendersLoneBdi`): importing it here would load it at startup.
 */
const rendersLoneBdi = (children: ReactNode): boolean => {
  if (!isValidElement<{ as?: unknown }>(children)) {
    return false;
  }
  const { props, type } = children;
  return (
    type === "bdi" ||
    (typeof type === "function" &&
      "rendersLoneBdi" in type &&
      (props.as === undefined || props.as === "bdi"))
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
