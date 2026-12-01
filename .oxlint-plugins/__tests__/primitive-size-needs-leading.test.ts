import { expect, test } from "bun:test";

import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

const RULE = "primitive-size-needs-leading";

test("reports a caller font size without a leading on the primitives", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        '<TableCell className="text-xs" />;',
        '<TableHead className={cn("text-sm", extra)} />;',
        '<DialogTitle className={wide ? "text-base" : "text-lg"} />;',
        `<PopoverTitle className={\`text-sm \${extra}\`} />;`,
        '<CourtBadge className="px-0.5 text-[9px]" />;',
        '<SheetTitle className="!text-lg" />;',
      ].join("\n"),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([1, 2, 3, 4, 5, 6]);
});

test("allows a stated line height, a variant or modified size, and other elements", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        '<TableCell className="text-xs leading-(--text-xs--line-height)" />;',
        '<TableCell className="text-xs leading-5" />;',
        '<PopoverTitle className="text-sm/5" />;',
        '<TableCell className="sm:text-sm" />;',
        '<TableCell className="text-end text-muted-foreground" />;',
        '<OtherCell className="text-xs" />;',
        "<TableCell className={classNames} />;",
      ].join("\n"),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([]);
});

test("autofixes a bare scale size in a plain string to its own line height", async () => {
  expect(
    await runSingleRule(
      RULE,
      [
        '<TableCell className="bg-muted text-xs whitespace-normal" />;',
        '<CourtBadge className="text-[9px]" />;',
        '<PopoverTitle className={cn("text-sm", extra)} />;',
      ].join("\n"),
      { sourcePath: "source.tsx", fix: true },
    ),
  ).toEqual({
    lines: [2, 3],
    source: [
      '<TableCell className="bg-muted text-xs leading-(--text-xs--line-height) whitespace-normal" />;',
      '<CourtBadge className="text-[9px]" />;',
      '<PopoverTitle className={cn("text-sm", extra)} />;',
    ].join("\n"),
  });
});
