import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "dotted-detail-owner";
const SOURCE_PATH = "apps/web/src/components/dotted-detail-owner.fixture.tsx";

const reported = async (lines: readonly string[]) =>
  await lintSingleRule(RULE, lines.join("\n"), { sourcePath: SOURCE_PATH });

// The first six are the class strings this rule replaced, as they were written.
test("rejects a hand-drawn dotted underline", async () => {
  const lines = [
    'const a = <span className="font-medium underline decoration-dotted underline-offset-4" />;',
    'const b = <a className="hover:text-foreground focus-visible:ring-ring rounded-xs underline decoration-dotted underline-offset-2" href="/x" />;',
    'const c = <BidiText className="hover:text-foreground text-start underline decoration-dotted underline-offset-2" />;',
    'const UNVERIFIED_CITATION_CHIP_CLASS = "text-muted-foreground text-2xs italic underline decoration-dotted";',
    'const d = <PopoverTrigger className={cn("text-inherit decoration-dotted hover:underline", className)} />;',
    'export const UNDERLINED_CITATION_CLASS_NAME = "decoration-foreground-placeholder rounded-xs underline decoration-dotted";',
    'const e = <span className="hover:decoration-dotted" />;',
    `const f = <span className={\`underline decoration-dotted \${size}\`} />;`,
    'const g = <span className="[text-decoration-style:dotted]" />;',
    'const h = <span style={{ textDecorationStyle: "dotted" }} />;',
    'const i = <span style={{ textDecoration: "underline dotted" }} />;',
    "const css = `.term { text-decoration: underline dotted; }`;",
    'const j = <span className="[text-decoration:underline_dotted]" />;',
    'const k = <span className="hover:![text-decoration-style:dotted]" />;',
    'const l = <span className="hover:decoration-dotted!" />;',
    "const upper = `.term { TEXT-DECORATION: UNDERLINE DOTTED; }`;",
    'const m = <span style={{ textDecorationStyle: open ? "solid" : "dotted" }} />;',
    `const n = <span style={{ textDecoration: \`underline dotted \${color}\` }} />;`,
  ];
  expect(await reported(lines)).toEqual(lines.map((_, index) => index + 1));
});

test("accepts the owner, marks on text, links and dotted borders", async () => {
  expect(
    await reported([
      "const a = <DottedDetail detail={detail} title={title}>{words}</DottedDetail>;",
      'const b = <TextMark tone="muted" variant="dotted" />;',
      'const c = <a className="underline underline-offset-2" href="/x" />;',
      'const d = <div className="border-b border-dotted" />;',
      'const e = "A dotted underline says more is here";',
      'const f = { line: "underline", style: "dotted" };',
      'const g = <span className="decoration-wavy" />;',
      'const h = <span className="[text-decoration:underline] border-dotted" />;',
      "const i = `.term { text-decoration: underline; border: 1px dotted; }`;",
      'const j = <span style={{ textDecorationStyle: kind === "dotted" ? "wavy" : "solid" }} />;',
      'const k = <span style={{ borderStyle: "dotted" }} />;',
    ]),
  ).toEqual([]);
});
