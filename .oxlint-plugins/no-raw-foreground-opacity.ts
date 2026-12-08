import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Context, Ranged } from "@oxlint/plugins";

// Detect foreground opacity utilities that should use named attenuation
// tokens instead.
//
// Safe:
//   text-foreground-muted
//   placeholder:text-foreground-placeholder
//   decoration-foreground-disabled
//   border-foreground-disabled
//
// Flagged:
//   text-muted-foreground/60
//   hover:text-foreground/80
//   placeholder:text-muted-foreground/64
//   bg-muted-foreground/50
//   text-foreground-subtle
//   text-foreground-disabled              (outside a disabled-state variant)
//
// Safe for the disabled attenuation:
//   aria-disabled:text-foreground-disabled
//   data-disabled:text-foreground-disabled
//   group-data-[disabled]:text-foreground-disabled
//   [&:disabled]:text-foreground-disabled
//   [&[aria-disabled=true]]:text-foreground-disabled
//   group-[:disabled]:text-foreground-disabled
//
// `foreground-subtle` (50%) and `foreground-disabled` (40%) attenuate the
// foreground. Composited on the light page they stand near 3.4:1 and 2.6:1,
// under the 4.5:1 WCAG AA asks of text, so they may fill or tint (a swatch,
// `bg-foreground-subtle`, a `border-foreground-disabled` rule) but never
// colour text. The one exception WCAG makes is a disabled control, so
// `text-foreground-disabled` is allowed only behind a disabled-state variant
// (`disabled:`, `aria-disabled:`, `data-disabled:`, `data-[disabled]:`, the
// arbitrary `[&:disabled]:`, `[&[disabled]]:`, `[&[aria-disabled=true]]:` and
// `[&[data-disabled]]:`, and their `group-`, `peer-` and `in-` forms).
// Secondary text is `text-muted-foreground` or `text-foreground-muted`, which
// `scripts/theme-text-contrast.test.ts` holds to 4.5:1 in every palette.

const TEXT_FOREGROUND_OPACITY_PATTERN =
  /(?:^|:)(?:text|decoration|bg|border|ring)-(?:muted-foreground|foreground)\/(?:40|45|50|60|64|70|72|80)(?:\b|$)/;

// The two attenuations as a text colour, in every spelling Tailwind accepts:
// the named utility, the `(--var)` shorthand and an arbitrary `[var()]`,
// with or without an opacity suffix.
const ATTENUATED_TEXT_UTILITY =
  /^text-(?:foreground-(?<named>subtle|disabled)|\((?:color:)?--foreground-(?<short>subtle|disabled)\)|\[(?:color:)?var\(--foreground-(?<arbitrary>subtle|disabled)\)\])(?:\/\S+)?$/u;
// A variant that applies only while the element, its group, its peer or an
// ancestor is disabled. Anchored whole, so `not-disabled:` and
// `group-not-disabled:` (which apply while enabled) never qualify.
const DISABLED_VARIANT =
  /^(?:(?:group|peer|in)-)?(?:disabled|aria-disabled|data-disabled|data-\[disabled(?:=true)?\]|aria-\[disabled=true\])(?:\/[\w-]+)?$/u;
// The same states as an arbitrary variant: `[&…]` on the element itself, or
// `group-[…]`, `peer-[…]` and `in-[…]` on a relative. Anchored whole, so a
// negation (`[&:not(:disabled)]`) or a descendant (`[&_:disabled]`) never
// qualifies.
const ARBITRARY_DISABLED_VARIANT =
  /^(?:\[&|(?:group|peer|in)-\[)(?::disabled|\[(?:disabled|data-disabled(?:=["']?true["']?)?|aria-disabled=["']?true["']?)\])\](?:\/[\w-]+)?$/u;

/** A class's variants and utility, split on the colons outside brackets. */
const splitVariants = (token: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (const character of token) {
    if (character === "[" || character === "(") {
      depth += 1;
    } else if (character === "]" || character === ")") {
      depth -= 1;
    }
    if (character === ":" && depth === 0) {
      parts.push(part);
      part = "";
    } else {
      part += character;
    }
  }
  return [...parts, part];
};

/** Which attenuation `token` colours text with, if any. */
const attenuatedTextOf = (token: string) => {
  const parts = splitVariants(token);
  // Tailwind's important modifier, `!` before (v3) or after (v4) the utility.
  const utility = (parts.at(-1) ?? "").replace(/^!|!$/gu, "");
  const groups = ATTENUATED_TEXT_UTILITY.exec(utility)?.groups;
  const attenuation = groups?.named ?? groups?.short ?? groups?.arbitrary;
  if (
    attenuation === "disabled" &&
    parts
      .slice(0, -1)
      .some(
        (variant) =>
          DISABLED_VARIANT.test(variant) ||
          ARBITRARY_DISABLED_VARIANT.test(variant),
      )
  ) {
    return undefined;
  }
  return attenuation;
};

type ReportContext = Pick<Context, "report">;

function checkValue(context: ReportContext, node: Ranged, value: string) {
  for (const token of value.split(/\s+/)) {
    if (TEXT_FOREGROUND_OPACITY_PATTERN.test(token)) {
      context.report({
        node,
        messageId: "rawForegroundOpacity",
        data: { match: token },
      });
      return;
    }
    if (attenuatedTextOf(token) !== undefined) {
      context.report({
        node,
        messageId: "attenuatedText",
        data: { match: token },
      });
      return;
    }
  }
}

export default eslintCompatPlugin({
  meta: { name: "no-raw-foreground-opacity" },
  rules: {
    "no-raw-foreground-opacity": {
      meta: {
        type: "problem",
        messages: {
          rawForegroundOpacity:
            "Raw foreground opacity '{{match}}' hides visual intent. " +
            "Use a named token such as text-foreground-muted, " +
            "text-foreground-placeholder, border-foreground-disabled, " +
            "or text-foreground-strong-muted.",
          attenuatedText:
            "'{{match}}' colours text below the 4.5:1 contrast text needs: " +
            "foreground-subtle and foreground-disabled are attenuations for " +
            "fills, and foreground-disabled colours text only behind a " +
            "disabled-state variant (aria-disabled:, data-[disabled]:, " +
            "[&:disabled]:). Use " +
            "text-muted-foreground or text-foreground-muted for secondary text.",
        },
      },
      createOnce(context) {
        return {
          Literal(node) {
            if (typeof node.value !== "string") {
              return;
            }

            checkValue(context, node, node.value);
          },
          TemplateElement(node) {
            checkValue(context, node, node.value.raw);
          },
        };
      },
    },
  },
});
