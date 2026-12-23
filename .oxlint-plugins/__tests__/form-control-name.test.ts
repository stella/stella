import { expect, test } from "bun:test";

import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

const IMPORTS =
  'import { Input } from "@stll/ui/input";\nimport { Label } from "@stll/ui/label";\n';

const RULE = "form-control-name";
const SOURCE = { sourcePath: "source.tsx" };

const fixed = async (markup: string) => {
  const { source } = await runSingleRule(
    RULE,
    `${IMPORTS}const id = useId();\nconst form = <div>${markup}</div>;\n`,
    { ...SOURCE, fix: true },
  );
  return {
    left: (await lintSingleRule(RULE, source, SOURCE)).length,
    markup: source.split("<div>").at(1)?.split("</div>").at(0),
  };
};

test("a label is tied to the control right after it", async () => {
  expect(await fixed("<Label>{name}</Label><Input id={id} />")).toEqual({
    left: 0,
    markup: "<Label htmlFor={id}>{name}</Label><Input id={id} />",
  });
  expect(await fixed("<Label htmlFor={id}>{name}</Label><Input />")).toEqual({
    left: 0,
    markup: "<Label htmlFor={id}>{name}</Label><Input id={id} />",
  });
});

test("no name is made up from a placeholder or a distant label", async () => {
  for (const markup of [
    '<Input placeholder="0.00" />',
    "<Label>{name}</Label><Input />",
    "<Label>{name}</Label><p>{hint}</p><Input id={id} />",
  ]) {
    const result = await fixed(markup);
    expect(result.markup).toBe(markup);
    expect(result.left).toBeGreaterThan(0);
  }
});
