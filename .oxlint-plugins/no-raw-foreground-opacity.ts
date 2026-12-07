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
//
// `foreground-subtle` (50%) and `foreground-disabled` (40%) attenuate the
// foreground. Composited on the light page they stand near 3.4:1 and 2.6:1,
// under the 4.5:1 WCAG AA asks of text, so they may fill or tint (a swatch,
// `bg-foreground-subtle`, a `border-foreground-disabled` rule) but never
// colour text. The one exception WCAG makes is a disabled control, so
// `text-foreground-disabled` is allowed only behind a disabled-state variant
// (`disabled:`, `aria-disabled:`, `data-disabled:`, `group-disabled:`, ...).
// Secondary text is `text-muted-foreground` or `text-foreground-muted`, which
// `scripts/theme-text-contrast.test.ts` holds to 4.5:1 in every palette.

const TEXT_FOREGROUND_OPACITY_PATTERN =
  /(?:^|:)(?:text|decoration|bg|border|ring)-(?:muted-foreground|foreground)\/(?:40|45|50|60|64|70|72|80)(?:\b|$)/;

// Any variant (`hover:`, `md:`, `placeholder:`) and any opacity suffix.
const SUBTLE_TEXT_PATTERN = /(?:^|:)text-foreground-subtle(?:\/\d+)?$/;
const DISABLED_TEXT_PATTERN = /(?:^|:)text-foreground-disabled(?:\/\d+)?$/;
// A variant that applies only while the element is disabled.
const DISABLED_VARIANT =
  /^(?:[\w-]+-)?(?:disabled|aria-disabled|data-disabled)$/;

const isDisabledStateOnly = (token: string) =>
  token
    .split(":")
    .slice(0, -1)
    .some(
      (variant) =>
        !variant.startsWith("not-") && DISABLED_VARIANT.test(variant),
    );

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
    if (
      SUBTLE_TEXT_PATTERN.test(token) ||
      (DISABLED_TEXT_PATTERN.test(token) && !isDisabledStateOnly(token))
    ) {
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
            "disabled-state variant (aria-disabled:, data-disabled:). Use " +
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
