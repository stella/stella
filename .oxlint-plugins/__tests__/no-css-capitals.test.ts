import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "no-css-capitals";
const SOURCE_PATH = "apps/web/src/components/no-css-capitals.fixture.tsx";

const reported = async (lines: readonly string[]) =>
  await lintSingleRule(RULE, lines.join("\n"), { sourcePath: SOURCE_PATH });

test("rejects the class wherever a class string is written", async () => {
  const lines = [
    'const a = <p className="text-xs uppercase" />;',
    'const b = <p className="uppercase" />;',
    'const c = <p className={cn(open && "uppercase", className)} />;',
    'const d = cva("text-sm", { variants: { tone: { code: "uppercase" } } });',
    'const LABEL_CLASS = "uppercase";',
    'const e = "text-muted-foreground px-2 font-medium uppercase";',
    `const f = <p className={\`uppercase \${size}\`} />;`,
    'const g = <Row labelClassName="sm:uppercase" />;',
    'const h = <p className="text-xs [text-transform:uppercase]" />;',
    'const i = { titleClassName: "uppercase!" };',
  ];
  expect(await reported(lines)).toEqual(lines.map((_, index) => index + 1));
});

test("rejects the style behind the class", async () => {
  const lines = [
    'const a = <p style={{ textTransform: "uppercase" }} />;',
    'element.style.textTransform = "uppercase";',
    "const css = `.note { font-size: 1rem; text-transform: uppercase; }`;",
    'const label = { textTransform: caps ? "uppercase" : "none" };',
  ];
  expect(await reported(lines)).toEqual(lines.map((_, index) => index + 1));
});

test("accepts prose, values and capitals written in the text", async () => {
  expect(
    await reported([
      'const a = "Use uppercase AND, OR, NOT";',
      'const b = mode === "uppercase" ? "text-xs" : "text-sm";',
      'const c = cn("text-xs", mode === "uppercase" && "font-mono");',
      'const d = ["as-written", "lowercase", "uppercase"];',
      "const e = <span className='text-xs'>{language.toUpperCase()}</span>;",
      'const f = <span className="[text-transform:inherit]" />;',
      'const g = <Text transform="uppercase" />;',
    ]),
  ).toEqual([]);
});
