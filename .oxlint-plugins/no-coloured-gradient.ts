// Colour behind the product comes from one place: `FlutedGlass`.
//
// Setup and previews sit on the brand's fluted glass (`@stll/ui/fluted-glass`,
// `calm` or `heavy`), which takes no artwork, so there is one glass. A
// gradient of a screen's own, in CSS or drawn as an SVG, reads as another
// product, and is the first thing a generated screen reaches for. A CSS
// gradient that only fades a surface into itself (a scroll edge, a mask, a
// skeleton's shine) carries no colour and stays free; a drawn one is always
// flagged, since CSS already does the fades.
//
// Flagged:
//   <div className="bg-linear-to-b from-blue-100 to-white" />
//   <div className="from-primary/20 bg-radial to-transparent" />
//   <div className="bg-[linear-gradient(120deg,#cae1fb,transparent)]" />
//   style={{ backgroundImage: "linear-gradient(var(--option-blue), white)" }}
//   <linearGradient id="rays">, <LinearGradient colors={…} />
// Allowed:
//   <FlutedGlass variant="calm" />
//   "from-background bg-linear-to-t to-transparent"
//   "[mask-image:linear-gradient(to_bottom,black,transparent)]"
//
// Every string in scope is read, because class names travel through
// constants, `cn()` and variant maps. Colour pickers draw the spectrum
// itself and are excluded in the config. There is no autofix: the
// repair replaces the element.

import type { ESTree, Plugin } from "@oxlint/plugins";

import { classBaseName } from "./utils.ts";

// `utils.ts` splits class strings at brackets too, which would cut
// `via-(--option-blue)` in two.
const SPLIT = /[\s"'`{}]+/u;

const HUE =
  "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
/** Tokens that carry a colour, by the names the theme gives them. */
const COLOURED_TOKEN = `option-[a-z]+|primary|accent|info|success|warning|destructive|brand|(?:${HUE})(?:-[\\d]+)?`;

const GRADIENT_UTILITY = /^-?bg-(?:linear|radial|conic|gradient)(?:-|$|\/)/u;
const COLOURED_STOP = new RegExp(
  `^(?:from|via|to)-(?:\\(--)?(?:color-)?(?:${COLOURED_TOKEN})(?:[\\/)]|$)`,
  "u",
);
const GRADIENT_FUNCTION = /(?:linear|radial|conic)-gradient\(/gu;
const COLOURED_VALUE = new RegExp(
  `#(?![0]{3,8}\\b|[fF]{3,8}\\b)[\\da-fA-F]{3,8}\\b|--(?:color-)?(?:${COLOURED_TOKEN})\\b|\\b(?:${HUE})\\b`,
  "u",
);

/** The text of each gradient function in `value`, to its closing bracket. */
const gradientFunctions = (value: string): string[] =>
  [...value.matchAll(GRADIENT_FUNCTION)].map(({ index }) => {
    let depth = 0;
    for (let at = index; at < value.length; at += 1) {
      const character = value[at];
      if (character === "(") {
        depth += 1;
      } else if (character === ")") {
        depth -= 1;
        if (depth === 0) {
          return value.slice(index, at + 1);
        }
      }
    }
    return value.slice(index);
  });

/** An SVG's gradients, and the native view of the same name. */
const GRADIENT_ELEMENT = /^(?:linear|radial)gradient$/iu;
const GRADIENT_MARKUP = /<(?:linear|radial)gradient\b/iu;

/** `LinearGradient` for both `<LinearGradient>` and `<Svg.LinearGradient>`. */
const elementName = (name: ESTree.JSXElementName): string => {
  switch (name.type) {
    case "JSXIdentifier":
      return name.name;
    case "JSXMemberExpression":
      return name.property.name;
    case "JSXNamespacedName":
      return name.name.name;
    default:
      return "";
  }
};

const paintsColour = (value: string): boolean => {
  if (gradientFunctions(value).some((text) => COLOURED_VALUE.test(text))) {
    return true;
  }
  const utilities = value.split(SPLIT).map((token) => classBaseName(token));
  return (
    utilities.some((utility) => GRADIENT_UTILITY.test(utility)) &&
    utilities.some((utility) => COLOURED_STOP.test(utility))
  );
};

export default {
  meta: { name: "no-coloured-gradient" },
  rules: {
    "no-coloured-gradient": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          colouredGradient:
            "Colour behind the product comes from `FlutedGlass` " +
            "(`@stll/ui/fluted-glass`): `calm` behind steps, `heavy` to open " +
            "or close a flow. A fade may only use the surface it fades " +
            "into (`from-background`, a mask).",
          drawnGradient:
            "A drawn gradient is a backdrop of its own. Colour behind the " +
            "product comes from `FlutedGlass` (`@stll/ui/fluted-glass`); " +
            "fade a surface with a CSS mask or `from-background`.",
        },
      },
      createOnce(context) {
        const check = (node: ESTree.Node, value: string) => {
          if (GRADIENT_MARKUP.test(value)) {
            context.report({ node, messageId: "drawnGradient" });
          } else if (paintsColour(value)) {
            context.report({ node, messageId: "colouredGradient" });
          }
        };
        return {
          JSXOpeningElement(node) {
            if (GRADIENT_ELEMENT.test(elementName(node.name))) {
              context.report({ node, messageId: "drawnGradient" });
            }
          },
          Literal(node) {
            if (typeof node.value === "string") {
              check(node, node.value);
            }
          },
          TemplateElement(node) {
            check(node, node.value.raw);
          },
        };
      },
    },
  },
} satisfies Plugin;
