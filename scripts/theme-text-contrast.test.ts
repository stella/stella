import { expect, test } from "bun:test";

import { contrastRatio } from "../apps/web/e2e/helpers/contrast-ratio";
import { compositeOver, THEME_SCHEMES, themeColorOf } from "./theme-contrast";

// Text needs 4.5:1 against what it sits on (WCAG 1.4.3, AA; placeholder text
// has no exemption). These are the foreground tokens product text is coloured
// with; each translucent one is composited onto the surface first, as the
// browser paints it.
const TEXT_TOKENS = [
  "--foreground",
  "--foreground-strong-muted",
  "--foreground-label",
  "--foreground-ghost",
  "--foreground-placeholder",
  "--muted-foreground",
  "--foreground-muted",
] as const;

// The foreground ladder, faintest first. Call sites pair neighbouring steps
// to rank text (a weekend beside a weekday, a step to come beside a step
// done), so a palette may move the steps but never reorder them.
const LADDER = [
  "--foreground-disabled",
  "--foreground-subtle",
  "--foreground-muted",
  "--foreground-placeholder",
  "--foreground-ghost",
  "--foreground-label",
  "--foreground-strong-muted",
  "--foreground",
] as const;

// Opaque surfaces text sits on, and the translucent fills (a hovered row, a
// muted panel, a secondary chip) laid over each of them. The sidebar's
// accent is the sidebar's own row fill.
const OPAQUE_SURFACES = [
  "--background",
  "--card",
  "--popover",
  "--sidebar",
] as const;
const LAYERED_SURFACES = ["--muted", "--accent", "--secondary"] as const;

/** Every surface the scheme paints, by name, as an opaque colour. */
const surfacesOf = (selectors: readonly string[]) =>
  OPAQUE_SURFACES.flatMap((surface) => {
    const ground = themeColorOf(selectors, surface);
    return [
      { name: surface, ground },
      ...LAYERED_SURFACES.map((layer) => ({
        name: `${layer} over ${surface}`,
        ground: compositeOver(themeColorOf(selectors, layer), ground),
      })),
    ];
  }).concat({
    name: "--sidebar-accent over --sidebar",
    ground: compositeOver(
      themeColorOf(selectors, "--sidebar-accent"),
      themeColorOf(selectors, "--sidebar"),
    ),
  });

const ratioOn = (selectors: readonly string[], token: string, ground: string) =>
  contrastRatio(compositeOver(themeColorOf(selectors, token), ground), ground);

test("compositing blends a translucent colour over its surface", () => {
  expect(compositeOver("#17171780", "#fff")).toBe("#8b8b8b");
  expect(compositeOver("#000", "#ffffff")).toBe("#000000");
});

for (const [scheme, selectors] of Object.entries(THEME_SCHEMES)) {
  test(`text tokens stand 4.5:1 on every surface (${scheme})`, () => {
    const failures = surfacesOf(selectors).flatMap(({ name, ground }) =>
      TEXT_TOKENS.flatMap((token) => {
        const ratio = ratioOn(selectors, token, ground);
        return ratio >= 4.5 ? [] : [`${token} on ${name}: ${ratio.toFixed(2)}`];
      }),
    );
    expect(failures).toEqual([]);
  });

  test(`the foreground ladder keeps its order on every surface (${scheme})`, () => {
    const inversions = surfacesOf(selectors).flatMap(({ name, ground }) => {
      const ratio = (token: string) => ratioOn(selectors, token, ground);
      const steps: [string, string][] = [
        ...LADDER.slice(1).map((token, index): [string, string] => [
          LADDER[index] ?? token,
          token,
        ]),
        ["--foreground-muted", "--muted-foreground"],
        ["--muted-foreground", "--foreground-label"],
      ];
      return steps.flatMap(([fainter, stronger]) =>
        ratio(fainter) < ratio(stronger)
          ? []
          : [
              `${fainter} ${ratio(fainter).toFixed(2)} is not under ${stronger} ${ratio(stronger).toFixed(2)} on ${name}`,
            ],
      );
    });
    expect(inversions).toEqual([]);
  });
}
