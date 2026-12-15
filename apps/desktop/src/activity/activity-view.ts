import { Result } from "better-result";

/** The Activity window's two ways to see a day. */
const ACTIVITY_WINDOW_VIEWS = ["review", "calendar"] as const;
export type ActivityWindowView = (typeof ACTIVITY_WINDOW_VIEWS)[number];

/** Where the window keeps the view this person last chose. */
export const ACTIVITY_VIEW_STORAGE_KEY = "stella.activity.view";

/** The view this person last chose; Review until they choose. Storage that
 * cannot be read or written leaves the choice to this window. */
export const readStoredView = (): ActivityWindowView =>
  Result.try(() =>
    window.localStorage.getItem(ACTIVITY_VIEW_STORAGE_KEY),
  ).unwrapOr(null) === "calendar"
    ? "calendar"
    : "review";

export const storeView = (view: ActivityWindowView): void => {
  Result.try(() =>
    window.localStorage.setItem(ACTIVITY_VIEW_STORAGE_KEY, view),
  ).unwrapOr(undefined);
};
