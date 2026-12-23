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
//   cn("bg-linear-to-b", active && "from-blue-500"), "from-[#cae1fb]"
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

import { classBaseName, elementName } from "./utils.ts";

// `utils.ts` splits class strings at brackets too, which would cut
// `via-(--option-blue)` in two.
const SPLIT = /[\s"'`{}]+/u;

const HUE =
  "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
/** Tokens that carry a colour, by the names the theme gives them. */
const COLOURED_TOKEN = `option-[a-z]+|primary|accent|info|success|warning|destructive|brand|(?:${HUE})(?:-[\\d]+)?`;

/** A gradient's stop needs no gradient beside it: `cn()` often holds the two
 *  in separate strings, and nothing else takes a stop. */
const COLOURED_STOP = new RegExp(
  `^(?:from|via|to)-(?:\\(--)?(?:color-)?(?:${COLOURED_TOKEN})(?:[\\/)]|$)`,
  "u",
);
const ARBITRARY_STOP = /^(?:[a-z-]+:)*(?:from|via|to)-\[(?<value>.+)\]/u;
const GRADIENT_FUNCTION = /(?:linear|radial|conic)-gradient\(/gu;
const COLOURED_NAME = new RegExp(
  `--(?:color-)?(?:${COLOURED_TOKEN})\\b|\\b(?:${HUE})\\b`,
  "u",
);
const HEX_COLOUR = /#([\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})\b/giu;
const COLOUR_FUNCTION =
  /\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(([^()]*)\)/giu;

/** Black, white and every grey between, at any alpha, carry no colour. */
const hexHasHue = (digits: string): boolean => {
  const size = digits.length > 4 ? 2 : 1;
  const [red, green, blue] = [0, 1, 2].map((channel) =>
    digits.slice(channel * size, (channel + 1) * size).toLowerCase(),
  );
  return red !== green || green !== blue;
};

/** Whether a colour function with plain numbers names a hue. One built from
 *  variables is judged by their names. */
const functionHasHue = (name: string, values: string): boolean => {
  const [first = 0, second = 0, third = 0] = values
    .split(/[\s,/_]+/u)
    .filter((part) => part !== "")
    .map((part) => Number.parseFloat(part));
  if ([first, second, third].some((part) => Number.isNaN(part))) {
    return false;
  }
  switch (name.toLowerCase()) {
    case "rgb":
    case "rgba":
      return first !== second || second !== third;
    case "hwb":
      return second + third < 100;
    case "lab":
    case "oklab":
      return second !== 0 || third !== 0;
    // hsl's saturation and lch's chroma both stand second.
    default:
      return second !== 0;
  }
};

const namesColour = (value: string): boolean =>
  COLOURED_NAME.test(value) ||
  [...value.matchAll(HEX_COLOUR)].some(([, digits = ""]) =>
    hexHasHue(digits),
  ) ||
  [...value.matchAll(COLOUR_FUNCTION)].some(([, name = "", values = ""]) =>
    functionHasHue(name, values),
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

const isColouredStop = (token: string): boolean => {
  const arbitrary = ARBITRARY_STOP.exec(token)?.groups?.["value"];
  return arbitrary === undefined
    ? COLOURED_STOP.test(classBaseName(token))
    : namesColour(arbitrary);
};

const paintsColour = (value: string): boolean =>
  gradientFunctions(value).some((text) => namesColour(text)) ||
  value.split(SPLIT).some((token) => isColouredStop(token));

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
          JSXElement(node) {
            if (GRADIENT_ELEMENT.test(elementName(node) ?? "")) {
              context.report({
                node: node.openingElement,
                messageId: "drawnGradient",
              });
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
