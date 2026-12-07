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
