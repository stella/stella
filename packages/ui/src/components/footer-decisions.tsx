import { Fragment, isValidElement } from "react";
import type { ComponentProps, ReactElement, ReactNode } from "react";

import { Button } from "./button";
import type { ButtonProps } from "./button";
import { DecisionBar } from "./decision-bar";
import type { DialogClose } from "./dialog";

// Only a button in a decision slot gets the quiet outline. A portal opened
// by a control in that slot owns its own buttons.
const quietButton = (item: ReactElement): ReactElement =>
  isValidElement<ButtonProps>(item) &&
  item.type === Button &&
  item.props.variant === "ghost" &&
  !item.props.size?.startsWith("icon") ? (
    <Button {...item.props} variant="outline" />
  ) : (
    item
  );

const footerControl = (
  item: ReactElement,
  Close: typeof DialogClose,
): ReactElement => {
  if (
    isValidElement<ComponentProps<typeof DialogClose>>(item) &&
    item.type === Close
  ) {
    const { render } = item.props;
    if (isValidElement(render)) {
      const button = quietButton(render);
      if (button !== render) {
        return <Close {...item.props} render={button} />;
      }
    }
  }
  return quietButton(item);
};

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
const keyedControl = (
  item: ReactElement,
  position: number,
  close: typeof DialogClose,
) => (
  <Fragment key={item.key ?? `slot:${position}`}>
    {footerControl(item, close)}
  </Fragment>
);

/** Older footers give the final action last. Preserve mixed content (progress,
 * navigation, forms) and explicitly slotted bars without guessing roles. */
export const FooterDecisions = ({
  children,
  close,
}: {
  children: ReactNode;
  close: typeof DialogClose;
}): ReactNode => {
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
    return children;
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
  // A close that already follows the alternatives stays there in both layouts.
  const first = others.find((item) => item !== null && item !== destructive);
  const cancel = first?.type === close ? first : null;
  return (
    <DecisionBar
      footer
      main={keyedControl(main, last, close)}
      cancel={cancel && keyedControl(cancel, others.indexOf(cancel), close)}
      others={others.map((item, index) =>
        item === cancel || item === destructive || item === null
          ? null
          : keyedControl(item, index, close),
      )}
      destructive={
        destructive &&
        keyedControl(destructive, others.indexOf(destructive), close)
      }
    />
  );
};
