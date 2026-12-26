import { expect, test } from "bun:test";

import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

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

const fixed = async (source: string) =>
  await runSingleRule(RULE, source, { fix: true, sourcePath: SOURCE_PATH });

test("removes the class and leaves the rest of the string as it was", async () => {
  const cases = [
    // Among others, first and last.
    [
      'const a = <p className="text-xs uppercase font-medium" />;',
      'const a = <p className="text-xs font-medium" />;',
    ],
    [
      'const b = <p className="uppercase text-xs font-medium" />;',
      'const b = <p className="text-xs font-medium" />;',
    ],
    [
      'const c = <p className="text-xs font-medium uppercase" />;',
      'const c = <p className="text-xs font-medium" />;',
    ],
    // Under a variant, alone and beside the plain class.
    [
      'const d = <p className="text-xs md:uppercase font-medium" />;',
      'const d = <p className="text-xs font-medium" />;',
    ],
    [
      'const e = <p className="uppercase text-xs md:uppercase" />;',
      'const e = <p className="text-xs" />;',
    ],
    // In a composer's arguments and its condition.
    [
      'const f = cn("text-xs uppercase", open && "uppercase px-2", className);',
      'const f = cn("text-xs", open && "px-2", className);',
    ],
    // In a template: the space beside an expression has to stay.
    [
      `const g = cn(\`text-xs uppercase \${size}\`);`,
      `const g = cn(\`text-xs \${size}\`);`,
    ],
    [
      `const h = cn(\`\${size} uppercase text-xs\`);`,
      `const h = cn(\`\${size} text-xs\`);`,
    ],
    [
      `const i = cn(\`\${size} text-xs uppercase\`);`,
      `const i = cn(\`\${size} text-xs\`);`,
    ],
    [
      `const j = cn(\`\${size} uppercase \${tone}\`);`,
      `const j = cn(\`\${size} \${tone}\`);`,
    ],
    [
      `const k = cn(\`uppercase \${size} text-xs\`);`,
      `const k = cn(\`\${size} text-xs\`);`,
    ],
    [
      `const l = cn(\`text-xs \${size} uppercase\`);`,
      `const l = cn(\`text-xs \${size}\`);`,
    ],
  ] as const;
  const result = await fixed(cases.map(([source]) => source).join("\n"));
  expect(result.source.split("\n")).toEqual(cases.map(([, target]) => target));
  expect(result.lines).toEqual([]);

  // A second run finds nothing left to change.
  expect(await fixed(result.source)).toEqual({
    lines: [],
    source: result.source,
  });
});

test("leaves a string that holds nothing else to a person", async () => {
  const source = [
    'const a = <p className="uppercase" />;',
    'const b = cn("uppercase", className);',
    'const c = <p style={{ textTransform: "uppercase" }} />;',
    "const d = cn(`uppercase`);",
    // Half of a class made at run time: without it, `md:` would take `text-xs`.
    `const e = cn(\`\${variant}uppercase text-xs\`);`,
    `const f = cn(\`text-xs uppercase\${suffix}\`);`,
  ].join("\n");
  expect(await fixed(source)).toEqual({ lines: [1, 2, 3, 4, 5, 6], source });
});
