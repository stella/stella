/*
 * A search field's sizes, shared by `SearchField` and its loading face.
 * The standalone field is a full 44px row on phones and a text field's size
 * from `sm`. The `sm` toolbar field is drawn at the height of the `xs`
 * buttons beside it at every width (28px); under a coarse pointer it still
 * reaches 44px through an invisible area above and below the drawn box (never
 * to the sides, where the row's buttons sit) that focuses the input. Its text
 * stays 16px on phones, so focusing it does not zoom the page.
 */

/** The standalone field's group. */
export const SEARCH_FIELD_GROUP_CLASS = "min-h-11 sm:min-h-0";

/**
 * The toolbar field's group. The input is sized through the group
 * (`**:[input]`): its own wrapper is `display: contents` in a group, so
 * classes on the wrapper draw nothing. A 26px line plus the border is the
 * 28px box of an `xs` button.
 */
export const SEARCH_FIELD_COMPACT_GROUP_CLASS =
  "isolate pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-1/2 pointer-coarse:after:-z-10 pointer-coarse:after:min-h-11 pointer-coarse:after:-translate-y-1/2 **:[input]:min-h-6.5 **:[input]:leading-6.5";

/** A search field face's sizes, as `SearchField` draws them. */
export type SearchFieldFaceSize = "default" | "sm";

/** The face's box: the face drops the coarse-pointer floor of a text field's
 *  box where the live group has none. */
export const SEARCH_FIELD_FACE_BOX_CLASS = {
  default: SEARCH_FIELD_GROUP_CLASS,
  sm: "pointer-coarse:min-h-0",
} as const satisfies Record<SearchFieldFaceSize, string>;

/** The face's placeholder line: the line the live group gives its input. */
export const SEARCH_FIELD_FACE_LINE_CLASS = {
  default: "max-sm:h-11 max-sm:leading-11",
  sm: "min-h-6.5 leading-6.5",
} as const satisfies Record<SearchFieldFaceSize, string>;
