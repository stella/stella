// The look a tab strip (./tabs-classes.ts) and a filter strip
// (./toggle-group-classes.ts) share: a grey well with the chosen item raised
// out of it. Tabs switch panels and toggles press, so each keeps its own role
// and states; what they look like is written here only.

/** The well around the items. */
export const STRIP_WELL_CLASS =
  "bg-muted text-foreground-label rounded-lg p-0.5";

/** An item in a toolbar row: with its well as tall as the `sm` search field. */
export const STRIP_ITEM_HEIGHT_CLASS = "h-6 sm:h-6";

/** The chip under the chosen item, as an element of its own. */
export const STRIP_CHIP_CLASS =
  "bg-background dark:bg-input rounded-md shadow-sm/5";

/** The same classes on an item that is pressed. */
type WhenPressed<Classes extends string> =
  Classes extends `${infer First} ${infer Rest}`
    ? `${WhenPressed<First>} ${WhenPressed<Rest>}`
    : Classes extends `dark:${infer Class}`
      ? `dark:data-pressed:${Class}`
      : `data-pressed:${Classes}`;

/** That chip on a pressed item. The type ties it to `STRIP_CHIP_CLASS`: the
 *  classes are spelled out only because Tailwind reads them from the source. */
export const STRIP_PRESSED_CHIP_CLASS =
  "data-pressed:bg-background dark:data-pressed:bg-input data-pressed:rounded-md data-pressed:shadow-sm/5" satisfies WhenPressed<
    typeof STRIP_CHIP_CLASS
  >;
