// A gap between overlapping shapes is cut, never painted.
//
// A ring, border or outline in the page colour (`ring-background`) fakes a
// cutout: it separates an avatar from the one beneath it, or a marker from
// the line behind it, only while the surface under it is the page colour. On
// a card, a sidebar, or a row or button that tints on hover, the ring shows as
// a frame around every item.
//
// Flagged:
//   <span className="ring-background ring-2" />
//   <li className="border-background rounded-full border-2" />
//   cn("hover:outline-background", extra)
//   "ring-(--background) ring-2", "border-s-background/80"
// The repair:
//   - overlapping round items: the `overlap-stack` utility from
//     `@stll/ui` theme.css (`overlap-stack-<n>` sets the overlap), which
//     masks each item where the next one sits;
//   - a marker on a line: stop the line short of the marker;
//   - a badge on a tile: a mask on the tile.
//
// Every class string in scope is checked: the utilities travel through
// `cn()`/`cva()` arguments, templates and constants. There is no autofix:
// each repair changes the structure around the class.

// Extension is required, not stylistic: plugin sources load under Node's ESM
// resolver as well as Bun's, and Node does not infer one.
import { eslintCompatPlugin } from "@oxlint/plugins";

const SPLIT = /[\s"'`{}()]+/u;

// The class string splitter cuts `ring-(--background)` and
// `ring-[var(--background)]` at their parentheses, so the variable forms are
// matched on the whole string instead.
const VARIABLE_FORM =
  /(?:^|[\s"'`:!])(?:ring|outline|border(?:-[xytbse])?)-(?:\(--background\)|\[var\(--background\)\])/u;

const PAINTED_CUTOUT =
  /^(?:ring|outline|border(?:-[xytbse])?)-background(?:\/[\d.]+)?$/u;

const utilityOf = (token: string): string => {
  const bare = token.slice(token.lastIndexOf(":") + 1);
  const withoutLeading = bare.startsWith("!") ? bare.slice(1) : bare;
  return withoutLeading.endsWith("!")
    ? withoutLeading.slice(0, -1)
    : withoutLeading;
};

const paintsCutout = (value: string): boolean =>
  VARIABLE_FORM.test(value) ||
  value
    .split(SPLIT)
    .some((token) => token !== "" && PAINTED_CUTOUT.test(utilityOf(token)));

export default eslintCompatPlugin({
  meta: { name: "no-painted-cutout" },
  rules: {
    "no-painted-cutout": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          paintedCutout:
            "A ring, border or outline in the page colour fakes a cutout and " +
            "shows as a frame on any other surface (a card, a hovered row). " +
            "Cut the gap instead: `overlap-stack` (with `overlap-stack-<n>`) " +
            "for overlapping round items, a line that stops short of its " +
            "marker, or a mask on the shape under a badge.",
        },
      },
      createOnce(context) {
        return {
          Literal(node) {
            if (typeof node.value === "string" && paintsCutout(node.value)) {
              context.report({ node, messageId: "paintedCutout" });
            }
          },
          TemplateElement(node) {
            if (paintsCutout(node.value.raw)) {
              context.report({ node, messageId: "paintedCutout" });
            }
          },
        };
      },
    },
  },
});
