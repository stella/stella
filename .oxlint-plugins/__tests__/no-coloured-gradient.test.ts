import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_NAME = "no-coloured-gradient";

const lint = async (source: string) =>
  await lintSingleRule(RULE_NAME, source, { sourcePath: "backdrop.tsx" });

describe.serial(RULE_NAME, () => {
  test("reports gradients that carry a colour of their own", async () => {
    const source = [
      `export const _a = "bg-linear-to-b from-blue-100 to-white";`,
      `export const _b = "from-primary/20 bg-radial to-transparent";`,
      `export const _c = "dark:bg-gradient-to-r dark:via-(--option-blue)";`,
      `export const _d = "bg-[linear-gradient(120deg,#cae1fb,transparent)]";`,
      `export const _e = { backgroundImage: "radial-gradient(circle, var(--option-blue) 1px, transparent)" };`,
      "export const _f = `linear-gradient(to right, sky, white)`;",
      `export const _g = () => <div className={cn("flex", "bg-conic from-violet-500")} />;`,
      `export const _h = "bg-linear-to-b from-[#4f9bd1] to-transparent";`,
      `export const _i = "bg-linear-to-b dark:from-[var(--option-blue)]";`,
      `export const _j = (active: boolean) => cn("bg-linear-to-b", active && "from-blue-500");`,
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("reports a hue in every way CSS writes a colour", async () => {
    const hues = [
      "#4f9bd1",
      "#4f9bd180",
      "#9cf",
      "rgb(79, 155, 209)",
      "rgb(79 155 209 / 0.4)",
      "hsl(205 58% 56%)",
      "hwb(205 31% 18%)",
      "lab(61% -9 -34)",
      "lch(61% 35 255)",
      "oklab(0.66 -0.05 -0.1)",
      "oklch(0.65 0.15 240)",
      "color-mix(in srgb, #9ecfff 28%, transparent)",
    ];
    const greys = [
      "#00000080",
      "#ffffff80",
      "#777",
      "rgb(0 0 0 / 0.06)",
      "rgba(255,255,255,0.4)",
      "hsl(0 0% 50%)",
      "hwb(0 60% 40%)",
      "lab(50% 0 0)",
      "oklch(0.5 0 0)",
      "color-mix(in oklch, var(--background) 60%, transparent)",
    ];
    const source = [...hues, ...greys]
      .map(
        (colour, index) =>
          `export const _${index} = "linear-gradient(to top, ${colour}, transparent)";`,
      )
      .join("\n");

    expect(await lint(source)).toEqual(hues.map((_, index) => index + 1));
  });

  test("reports a gradient drawn as an element", async () => {
    const source = [
      `export const _a = () => <linearGradient id="rays" />;`,
      `export const _b = () => <radialGradient id="glow" />;`,
      `export const _c = () => <LinearGradient colors={["red"]} />;`,
      `export const _d = () => <Svg.RadialGradient id="glow" />;`,
      `export const _e = '<svg><linearGradient id="rays"/></svg>';`,
      `export const _f = () => <GradientLegend />;`,
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([1, 2, 3, 4, 5]);
  });

  test("accepts fades into the surface, masks and coloured text", async () => {
    const source = [
      `export const _a = "from-background via-background/90 bg-linear-to-t to-transparent";`,
      `export const _b = "[mask-image:linear-gradient(to_bottom,black_1.5rem,transparent)]";`,
      `export const _c = "linear-gradient(var(--color-card), var(--color-card))";`,
      `export const _d = "text-blue-500 bg-primary/10 hover:bg-info";`,
      `export const _e = "A plan from blue to green";`,
      `export const _f = "radial-gradient(circle, var(--color-border) 1px, transparent 1px)";`,
      `export const _g = "linear-gradient(to top, #000, rgba(0,0,0,0))";`,
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([]);
  });
});
