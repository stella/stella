import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("announced text in a primitive comes from props, never a literal", async () => {
  const cases = [
    ['<button aria-label="Close" />', true],
    ["<button aria-label={'Remove'} />", true],
    ["<button aria-label={`Close notification`} />", true],
    ['<button aria-label={open ? "Collapse" : label} />', true],
    ['<button aria-label={label ?? "Close"} />', true],
    [`<div aria-valuetext={\`Hue \${value}\`} role="slider" />`, true],
    ['<div {...{ "aria-label": "Color" }} />', true],
    ["<button aria-label={label} />", false],
    ["<button aria-label={labels.close} />", false],
    [`<button aria-label={\`\${label}: \${reason}\`} />`, false],
    ['<button aria-label="" />', false],
    ['<button aria-labelledby="title" />', false],
    ['<button title="Close" aria-label={label} />', false],
  ] as const;
  await Promise.all(
    [true, false].map(async (reported) => {
      const cohort = cases.filter(([, expected]) => expected === reported);
      const source = cohort
        .map(
          ([element], index) =>
            `export const Case${index} = ({ label, labels, open, reason, value }) => (${element});`,
        )
        .join("\n");
      expect(
        await lintSingleRule("no-literal-aria-label", source, {
          sourcePath: "source.tsx",
        }),
      ).toEqual(
        cohort.flatMap(([, expected], index) => (expected ? [index + 1] : [])),
      );
    }),
  );
});
