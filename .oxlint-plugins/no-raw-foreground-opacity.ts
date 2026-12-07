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
//
// `foreground-subtle` is a 50% attenuation of the foreground. Composited on
// the light page it stands near 3.4:1, under the 4.5:1 WCAG AA asks of text,
// so it may fill or tint (a swatch, `bg-foreground-subtle`) but never colour
// text. Secondary text is `text-muted-foreground`, which
// `scripts/theme-text-contrast.test.ts` holds to 4.5:1 in every palette.

const TEXT_FOREGROUND_OPACITY_PATTERN =
  /(?:^|:)(?:text|decoration|bg|border|ring)-(?:muted-foreground|foreground)\/(?:40|45|50|60|64|70|72|80)(?:\b|$)/;

// Any variant (`hover:`, `md:`, `placeholder:`) and any opacity suffix.
const SUBTLE_TEXT_PATTERN = /(?:^|:)text-foreground-subtle(?:\/\d+)?$/;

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
    if (SUBTLE_TEXT_PATTERN.test(token)) {
      context.report({
        node,
        messageId: "subtleText",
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
          subtleText:
            "'{{match}}' colours text below the 4.5:1 contrast text needs: " +
            "foreground-subtle is a 50% attenuation for fills, not text. " +
            "Use text-muted-foreground for secondary text.",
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
