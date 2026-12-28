import { createContext, use } from "react";

/**
 * Whether the editor draws a control inside one of its popups. It keeps the
 * app's own controls in its bar while there is room, and in its "…" menu
 * otherwise.
 */
export const FolioPopupContext = createContext(false);

export const useIsInFolioPopup = () => use(FolioPopupContext);
