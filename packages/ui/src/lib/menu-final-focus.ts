import type { Menu as MenuPrimitive } from "@base-ui/react/menu";

import { isEditableEventTarget } from "./editable-target";

type FinalFocus = MenuPrimitive.Popup.Props["finalFocus"];

const isWritingOutsideMenus = (active: Element | null): boolean =>
  isEditableEventTarget(active) && active?.closest('[role="menu"]') === null;

/**
 * Where a closing menu sends the focus. It does so once its closing motion
 * ends, and an element a caller names would get it even from a field that has
 * taken the caret meanwhile, such as the composer of a chat the menu opened.
 * That field keeps the caret. The boolean forms already leave it alone.
 */
export const menuFinalFocus = (finalFocus: FinalFocus): FinalFocus => {
  if (finalFocus === undefined || typeof finalFocus === "boolean") {
    return finalFocus;
  }
  return (closeType) => {
    if (isWritingOutsideMenus(document.activeElement)) {
      return false;
    }
    return typeof finalFocus === "function"
      ? finalFocus(closeType)
      : finalFocus.current;
  };
};
