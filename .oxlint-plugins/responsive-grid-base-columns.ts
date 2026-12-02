// A responsive grid names its narrowest layout's columns too.
//
// `grid md:grid-cols-3` lays out three columns from `md` and, below it, one
// implicit `auto` column. An `auto` track never shrinks below its items'
// min-content width: one item holding text that does not wrap (a name in
// `whitespace-pre` or `truncate`, an email, a long reference) and that does
// not clip itself widens the whole column past a phone's screen, and the
// region around it scrolls sideways. `grid-cols-1` is `minmax(0, 1fr)`: the
// same single column at the container's width, which content cannot widen.
// The flaw does not show until long content arrives, so it is reported on the
// class string rather than found on a page.
//
// Flagged (a display `grid` whose column templates all wait on a min-width
// breakpoint or container query):
//   "grid gap-3 md:grid-cols-3"
//   "col-span-full grid gap-3 md:grid-cols-subgrid"
//   "grid gap-4 @md:grid-cols-2"
// Allowed:
//   "grid grid-cols-1 gap-3 md:grid-cols-3"   the phone column is named
//   "grid gap-1.5"                            no responsive columns at all
//   "grid max-lg:grid-cols-1 lg:grid-cols-2"  a max-width variant names it
//   "md:grid md:grid-cols-2"                  not a grid below `md`
//
// Analysis boundary: this reads one class string at a time. Columns composed
// from another string or an inline `gridTemplateColumns` style are not seen;
// a grid built that way names its narrow columns in the same place.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { classBaseName, classTokens, classVariants } from "./utils.ts";

// Min-width screen and container breakpoints: the variants that leave the
// layout below them to the base classes.
const MIN_WIDTH_VARIANT =
  /^(?:sm|md|lg|xl|2xl|min-\[[^\]]+\]|@(?:3xs|2xs|xs|sm|md|lg|xl|[2-7]xl)|@min-\[[^\]]+\])$/u;

const ARBITRARY_COLUMNS = "[grid-template-columns:";

const withoutImportant = (utility: string): string =>
  utility.replace(/^!|!$/gu, "");

// The variant prefix of a token that sets the column template, or null for a
// token that does not. An arbitrary property keeps its own colon inside the
// brackets, so its prefix is what precedes the bracket.
const columnTemplateVariants = (token: string): string | null => {
  const arbitrary = token.indexOf(ARBITRARY_COLUMNS);
  if (arbitrary !== -1) {
    return token.slice(0, arbitrary).replace(/:$/u, "");
  }
  return withoutImportant(classBaseName(token)).startsWith("grid-cols-")
    ? classVariants(token)
    : null;
};

const leavesNarrowColumnsImplicit = (value: string): boolean => {
  const tokens = classTokens(value);
  if (!tokens.some((token) => withoutImportant(token) === "grid")) {
    return false;
  }
  const variants = tokens
    .map(columnTemplateVariants)
    .filter((variant) => variant !== null);
  return (
    variants.length > 0 &&
    variants.every((variant) => MIN_WIDTH_VARIANT.test(variant))
  );
};

export default eslintCompatPlugin({
  meta: { name: "responsive-grid-base-columns" },
  rules: {
    "responsive-grid-base-columns": {
      meta: {
        type: "problem",
        messages: {
          implicitNarrowColumns:
            "This grid sets its columns only from a breakpoint, so below it " +
            "the grid has one implicit `auto` column that content which does " +
            "not wrap widens past a phone's screen. Name the narrow columns " +
            "too, usually `grid-cols-1` (`minmax(0, 1fr)`).",
        },
      },
      createOnce(context) {
        return {
          Literal(node) {
            if (
              typeof node.value === "string" &&
              leavesNarrowColumnsImplicit(node.value)
            ) {
              context.report({ node, messageId: "implicitNarrowColumns" });
            }
          },
          // A template's chunks are one class string around its
          // interpolations: `grid ${gap} md:grid-cols-2` is read whole.
          TemplateLiteral(node) {
            const chunks = node.quasis.map((quasi) => quasi.value.raw);
            if (leavesNarrowColumnsImplicit(chunks.join(" "))) {
              context.report({ node, messageId: "implicitNarrowColumns" });
            }
          },
        };
      },
    },
  },
});
