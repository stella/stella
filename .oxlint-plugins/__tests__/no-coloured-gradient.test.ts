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
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([1, 2, 3, 4, 5, 6, 7]);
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
