// What a grouped list's two renderers share: the web's (./list-shell.tsx and
// ./list.tsx, a `ul`) and React Native's (./list.native.tsx, whose rows a
// virtualised list draws one by one).

/** A row's box: its height floor, its inset and the gap between its slots. */
export const LIST_ITEM_BOX_CLASS = "min-h-14 items-center gap-3 px-4 py-2.5";

/** Fixed 32px tile for an icon, logo or initial. */
export const LIST_ITEM_MEDIA_SIZE = 32;

/** The name over a group of rows. */
export const LIST_GROUP_TITLE_CLASS = "text-sm font-medium";

/** Where a row sits on its list's surface, which decides the edges it draws. */
export type ListPlace = "only" | "first" | "middle" | "last";

export const listPlace = (index: number, count: number): ListPlace => {
  if (count === 1) {
    return "only";
  }
  if (index === 0) {
    return "first";
  }
  return index === count - 1 ? "last" : "middle";
};
