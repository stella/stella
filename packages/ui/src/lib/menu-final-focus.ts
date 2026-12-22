import type { Menu as MenuPrimitive } from "@base-ui/react/menu";

import { isEditableEventTarget } from "./editable-target";

type FinalFocus = MenuPrimitive.Popup.Props["finalFocus"];

const fieldWithCaretOutsideMenus = (): HTMLElement | null => {
  const active = document.activeElement;
  return active instanceof HTMLElement &&
    isEditableEventTarget(active) &&
    active.closest('[role="menu"]') === null
    ? active
    : null;
};

/**
 * Where a closing menu sends the focus. It does so once its closing motion
 * ends, and an element a caller names would get it even from a field that has
 * taken the caret meanwhile, such as the composer of a chat the menu opened.
 * That field keeps the caret. The boolean forms already leave it alone. A
 * caller's function runs either way, since it may settle its own state.
 */
export const menuFinalFocus = (finalFocus: FinalFocus): FinalFocus => {
  if (finalFocus === undefined || typeof finalFocus === "boolean") {
    return finalFocus;
  }
  return (closeType) => {
    const field = fieldWithCaretOutsideMenus();
    const named =
      typeof finalFocus === "function"
        ? finalFocus(closeType)
        : finalFocus.current;
    if (field === null) {
      return named;
    }
    // The function may have moved the focus itself.
    if (document.activeElement !== field) {
      field.focus({ preventScroll: true });
    }
    return false;
  };
};
