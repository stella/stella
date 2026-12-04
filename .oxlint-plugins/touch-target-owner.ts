// A control's touch reach has one owner.
//
// Under a coarse pointer a control's invisible hit area reaches 2px past its
// box on every side (`TOUCH_TARGET_CLASS` in `@stll/ui/touch-target`): half
// the 4px gap of the densest row, so no control's area covers a neighbour's
// face and a tap on a control's edge reaches that control. A reach written by
// hand drifts from it: a centred 44px area spilled 8px over the next button
// in every toolbar row, and a phone-width `after:-inset-2` took the edge of
// whatever sat beside it.
//
// Flagged, outside the owner module (a pseudo-element's position or size
// under a coarse pointer, or a pseudo-element pushed past its control's box
// for every pointer):
//   "relative pointer-coarse:after:absolute pointer-coarse:after:min-h-11"
//   "after:absolute after:-inset-2 md:after:hidden"
//   "before:absolute before:-inset-x-2 before:-inset-y-3"
// Allowed:
//   cn("relative", TOUCH_TARGET_CLASS)          the owner's reach
//   "pointer-fine:after:absolute pointer-fine:after:-inset-x-2"
//                                               a mouse's reach on a tiny mark
//   "after:absolute after:inset-0"              a stretched link, no reach
//   "pointer-coarse:min-h-11"                   a control drawn finger-sized
//   "after:bg-border after:absolute after:-bottom-px after:h-px"
//                                               a drawn rule, not a hit area
//
// Analysis boundary: this reads class strings (string literals and template
// chunks), not the DOM, so a reach composed at run time is not seen.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { classTokens, filenameForContext } from "./utils.ts";

const OWNER_MODULE = /(?:^|\/)packages\/ui\/src\/lib\/touch-target\.ts$/u;

// A pseudo-element pushed outward: a negative inset or edge offset.
const OUTWARD_OFFSET =
  /^-(?:inset(?:-[xy])?|top|right|bottom|left|start|end)-/u;

// A variant chain split at the colons outside brackets: `md:after` is two
// variants, `supports-[display:grid]` one.
const splitVariants = (token: string): string[] => {
  const segments: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of token) {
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
  return segments;
};

// A painted or pass-through pseudo-element is a drawing (a rule, a tick, a
// border), not a hit area, wherever it sits.
// Only utilities that paint count: a background's size, position or repeat,
// a transparent colour and the resets draw nothing.
const DRAWING_UTILITY =
  /^(?:bg-(?!(?:transparent|none|inherit|auto|cover|contain|center|top|bottom|left|right|fixed|local|scroll|repeat|no-repeat|origin|clip|blend|size|position)(?:-|$))|border(?!-0$|-none$|-transparent$|-collapse$|-separate$|-spacing)|shadow(?!-none$|-transparent$)|ring(?!-0$|-transparent$)|outline(?!-none$|-0$|-hidden$|-transparent$)|pointer-events-none$)/u;
const PASS_THROUGH_UTILITY = /^pointer-events-none$/u;

type PseudoToken = {
  pseudo: "after" | "before";
  variants: string[];
  utility: string;
};

const pseudoToken = (token: string): PseudoToken | null => {
  const variants = splitVariants(token);
  const utility = (variants.pop() ?? "").replace(/^!|!$/gu, "");
  const pseudo = variants.find(
    (variant): variant is "after" | "before" =>
      variant === "after" || variant === "before",
  );
  return pseudo === undefined ? null : { pseudo, variants, utility };
};

// A token applies whenever another does when its variants are the
// pseudo-element alone or the same chain: `after:bg-x` covers
// `md:after:-inset-1`, `hover:after:bg-x` does not.
const appliesWith = (by: PseudoToken, token: PseudoToken): boolean =>
  by.pseudo === token.pseudo &&
  (by.variants.length === 1 ||
    by.variants.join(":") === token.variants.join(":"));

const containsReach = (value: string): boolean => {
  const tokens = classTokens(value)
    .map(pseudoToken)
    .filter((token) => token !== null);
  const isDrawn = (token: PseudoToken, utility: RegExp) =>
    tokens.some(
      (other) => utility.test(other.utility) && appliesWith(other, token),
    );
  return tokens.some((token) => {
    if (token.variants.includes("pointer-coarse")) {
      return !isDrawn(token, PASS_THROUGH_UTILITY);
    }
    return (
      OUTWARD_OFFSET.test(token.utility) &&
      !token.variants.includes("pointer-fine") &&
      !isDrawn(token, DRAWING_UTILITY)
    );
  });
};

export default eslintCompatPlugin({
  meta: { name: "touch-target-owner" },
  rules: {
    "touch-target-owner": {
      meta: {
        type: "problem",
        messages: {
          handWrittenReach:
            "A touch area's reach is owned by `TOUCH_TARGET_CLASS` " +
            "(`@stll/ui/touch-target`): 2px past the control on every side, " +
            "so it never covers a neighbouring control. Compose that class " +
            "instead of positioning or sizing a pseudo-element here.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return !OWNER_MODULE.test(filenameForContext(context));
          },
          Literal(node) {
            if (typeof node.value === "string" && containsReach(node.value)) {
              context.report({ node, messageId: "handWrittenReach" });
            }
          },
          TemplateElement(node) {
            if (containsReach(node.value.raw)) {
              context.report({ node, messageId: "handWrittenReach" });
            }
          },
        };
      },
    },
  },
});
