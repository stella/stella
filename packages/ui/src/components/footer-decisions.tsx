import { Fragment, isValidElement } from "react";
import type { ReactElement, ReactNode } from "react";

import { Button } from "./button";
import { DecisionBar } from "./decision-bar";
import { DecisionFooterContext } from "./decision-bar.shared";

const flatControls = (child: ReactNode): ReactNode[] => {
  if (child === null || child === undefined || typeof child === "boolean") {
    // Leave a hole so a conditional sibling cannot take the next control’s identity.
    return [null];
  }
  if (Array.isArray(child)) {
    return child.flatMap(flatControls);
  }
  if (
    isValidElement<{ children: ReactNode }>(child) &&
    child.type === Fragment
  ) {
    return flatControls(child.props.children);
  }
  return [child];
};

// Position in the original children, before removing absent controls or
// choosing the main action. A new trailing action must not inherit focus.
const keyedControl = (item: ReactElement, position: number) => (
  <Fragment key={item.key ?? `slot:${position}`}>{item}</Fragment>
);

/** Older footers give the final action last. Preserve mixed content (progress,
 * navigation, forms) and explicitly slotted bars without guessing roles. */
export const FooterDecisions = ({
  children,
  close,
}: {
  children: ReactNode;
  close: unknown;
}) => {
  const items = flatControls(children);
  if (
    !items.every(
      (child): child is ReactElement<{ variant?: string }> | null =>
        child === null ||
        (isValidElement(child) &&
          (child.type === Button ||
            child.type === close ||
            child.type === "button")),
    )
  ) {
    return (
      <DecisionFooterContext value={true}>{children}</DecisionFooterContext>
    );
  }
  let last = items.length - 1;
  while (last >= 0 && items[last] === null) {
    last -= 1;
  }
  const main = items[last];
  if (main === undefined || main === null) {
    return null;
  }
  const others = items.slice(0, last);
  const destructive = others.find((item) =>
    item?.props.variant?.startsWith("destructive"),
  );
  return (
    <DecisionFooterContext value={true}>
      <DecisionBar
        main={keyedControl(main, last)}
        others={others.map((item, index) =>
          item === destructive || item === null
            ? null
            : keyedControl(item, index),
        )}
        destructive={
          destructive && keyedControl(destructive, others.indexOf(destructive))
        }
      />
    </DecisionFooterContext>
  );
};
