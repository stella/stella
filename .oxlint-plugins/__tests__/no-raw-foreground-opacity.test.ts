import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("rejects raw attenuation on foreground and background utilities", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      'const classes = "text-muted-foreground/60";\nconst hover = "hover:text-foreground/80";\nconst fill = "bg-muted-foreground/50";',
    ),
  ).toEqual([1, 2, 3]);
});

test("rejects raw placeholder attenuation in template classes", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      `const classes = \`placeholder:text-muted-foreground/64 \${extra}\`;`,
    ),
  ).toEqual([1]);
});

test("accepts named attenuation tokens", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      'const classes = "text-foreground-muted placeholder:text-foreground-placeholder decoration-foreground-disabled border-foreground-disabled";',
    ),
  ).toEqual([]);
});

test("accepts opacity on unrelated color utilities", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      'const classes = "bg-warning/30 text-primary/80";',
    ),
  ).toEqual([]);
});

test("rejects the 50% subtle attenuation as a text colour, with any variant", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      [
        "const getRecencyClass = (age: number) =>",
        '  age < 7 ? "text-muted-foreground text-xs" : "text-foreground-subtle text-xs";',
        'const hover = "hover:text-foreground-subtle";',
        `const tinted = \`md:text-foreground-subtle/80 \${extra}\`;`,
      ].join("\n"),
    ),
  ).toEqual([2, 3, 4]);
});

test("accepts the subtle attenuation as a fill and muted text", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      'const swatch = "bg-foreground-subtle";\nconst text = "text-muted-foreground text-xs";',
    ),
  ).toEqual([]);
});

test("rejects the disabled attenuation on text that is not a disabled control", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      [
        "const LABEL_CLASS = {",
        '  auto: "text-foreground-disabled min-w-0 font-medium tracking-wide wrap-anywhere uppercase",',
        "};",
        'const step = done ? "text-muted-foreground" : "text-foreground-disabled";',
        'const hovered = "hover:text-foreground-disabled";',
        'const enabled = "not-disabled:text-foreground-disabled";',
      ].join("\n"),
    ),
  ).toEqual([2, 4, 5, 6]);
});

test("accepts the disabled attenuation behind a disabled-state variant", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      [
        'const day = "aria-disabled:text-foreground-disabled cursor-not-allowed";',
        'const box = "data-disabled:text-foreground-disabled";',
        'const field = "disabled:text-foreground-disabled";',
        'const row = "group-data-disabled:text-foreground-disabled";',
        'const rule = "border-foreground-disabled bg-foreground-disabled";',
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("rejects the attenuations in important, shorthand, arbitrary and opacity forms", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      [
        'const prefixed = "hover:!text-foreground-subtle";',
        'const suffixed = "text-foreground-disabled!";',
        'const shorthand = "text-(--foreground-subtle)";',
        'const arbitrary = "text-[var(--foreground-disabled)]";',
        'const typed = "text-[color:var(--foreground-subtle)]";',
        'const translucent = "text-foreground-subtle/[0.9]";',
        'const enabledGroup = "group-not-disabled:text-foreground-disabled";',
        'const enabledPeer = "peer-not-disabled:text-foreground-disabled";',
        'const containsDisabled = "has-disabled:text-foreground-disabled";',
        'const subtleWhileDisabled = "disabled:text-foreground-subtle";',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("accepts the disabled attenuation behind bracketed and important disabled variants", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      [
        'const bracketed = "data-[disabled]:text-foreground-disabled";',
        'const grouped = "group-data-[disabled]:text-foreground-disabled";',
        'const named = "group-aria-disabled/row:text-foreground-disabled";',
        'const important = "aria-disabled:text-foreground-disabled!";',
        'const chained = "not-aria-selected:aria-disabled:text-(--foreground-disabled)";',
        'const muted = "!text-foreground-muted text-(--muted-foreground)";',
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("accepts the disabled attenuation behind an arbitrary disabled-state variant", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      [
        'const self = "[&:disabled]:text-foreground-disabled";',
        'const attribute = "[&[disabled]]:text-foreground-disabled";',
        'const aria = "[&[aria-disabled=true]]:text-foreground-disabled";',
        "const quoted = \"[&[aria-disabled='true']]:text-foreground-disabled\";",
        'const data = "[&[data-disabled]]:text-(--foreground-disabled)";',
        'const grouped = "group-[:disabled]:text-foreground-disabled";',
        'const peered = "peer-[[data-disabled]]/field:text-foreground-disabled";',
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("rejects arbitrary variants that apply while the element is enabled", async () => {
  expect(
    await lintSingleRule(
      "no-raw-foreground-opacity",
      [
        'const negated = "[&:not(:disabled)]:text-foreground-disabled";',
        'const descendant = "[&_:disabled]:text-foreground-disabled";',
        'const falsy = "[&[aria-disabled=false]]:text-foreground-disabled";',
        'const hovered = "[&:hover]:text-foreground-disabled";',
        'const subtle = "[&:disabled]:text-foreground-subtle";',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 5]);
});
