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
// Flagged (a display `grid` or `inline-grid` with a column template behind a
// min-width breakpoint or container query and none for the narrow layout):
//   "grid gap-3 md:grid-cols-3"
//   "col-span-full grid gap-3 md:grid-cols-subgrid"
//   "grid gap-4 @md:grid-cols-2"
//   "grid md:grid-cols-2 hover:grid-cols-1"   a hover template is no base
// Allowed:
//   "grid grid-cols-1 gap-3 md:grid-cols-3"   the phone column is named
//   "grid gap-1.5"                            no responsive columns at all
//   "grid max-lg:grid-cols-1 lg:grid-cols-2"  a max-width variant names it
//   "md:grid md:grid-cols-2"                  not a grid below `md`
//
// Analysis boundary: this reads one class string at a time, or one template
// with its interpolations left opaque. Columns composed from another string
// or an inline `gridTemplateColumns` style are not seen; a grid built that
// way names its narrow columns in the same place.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { classTokens } from "./utils.ts";

// Min-width screen and container breakpoints: the variants that leave the
// layout below them to the base classes.
const MIN_WIDTH_VARIANT =
  /^(?:sm|md|lg|xl|2xl|min-\[[^\]]+\]|@(?:3xs|2xs|xs|sm|md|lg|xl|[2-7]xl)|@min-\[[^\]]+\])$/u;

// Max-width screen and container breakpoints: a template under them applies
// to the narrow layout.
const MAX_WIDTH_VARIANT =
  /^(?:max-(?:sm|md|lg|xl|2xl|\[[^\]]+\])|@max-(?:3xs|2xs|xs|sm|md|lg|xl|[2-7]xl|\[[^\]]+\]))$/u;

const ARBITRARY_COLUMNS = "[grid-template-columns:";

// Stands in for an interpolation when a template's chunks are read as one
// string. It is no separator, so a chunk it touches stays an unknown token:
// `grid${suffix}` is not read as `grid`.
const INTERPOLATION = "\u0000";

const withoutImportant = (utility: string): string =>
  utility.replace(/^!|!$/gu, "");

// A variant chain split at the colons outside brackets: `md:hover` is two
// variants, `supports-[display:grid]` one.
const variantSegments = (chain: string): string[] => {
  const segments: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of chain) {
    if (character === "[") {
      depth += 1;
    } else if (character === "]") {
      depth -= 1;
    }
    if (character === ":" && depth === 0) {
      segments.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  segments.push(current);
  return segments.filter((segment) => segment !== "");
};

// The variants of a token that sets the column template, or null for a token
// that does not. The utility is the last segment, so a bracket in a variant
// (`supports-[grid-template-columns:subgrid]:`) is not read as one; a token
// an interpolation touches is unknown and sets nothing.
const columnTemplateVariants = (token: string): string[] | null => {
  if (token.includes(INTERPOLATION)) {
    return null;
  }
  const segments = variantSegments(token);
  const utility = withoutImportant(segments.at(-1) ?? "");
  return utility.startsWith("grid-cols-") ||
    utility.startsWith(ARBITRARY_COLUMNS)
    ? segments.slice(0, -1)
    : null;
};

const isDisplayGrid = (token: string): boolean => {
  const utility = withoutImportant(token);
  return utility === "grid" || utility === "inline-grid";
};

const leavesNarrowColumnsImplicit = (value: string): boolean => {
  const tokens = classTokens(value);
  if (!tokens.some(isDisplayGrid)) {
    return false;
  }
  const templates = tokens
    .map(columnTemplateVariants)
    .filter((variants) => variants !== null);
  const responsive = templates.some((variants) =>
    variants.some((variant) => MIN_WIDTH_VARIANT.test(variant)),
  );
  const narrowNamed = templates.some((variants) =>
    variants.every((variant) => MAX_WIDTH_VARIANT.test(variant)),
  );
  return responsive && !narrowNamed;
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
            if (leavesNarrowColumnsImplicit(chunks.join(INTERPOLATION))) {
              context.report({ node, messageId: "implicitNarrowColumns" });
            }
          },
        };
      },
    },
  },
});
