import { expect, test } from "bun:test";

import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

const RULE = "no-stretched-button";

const IMPORTS = [
  'import { Button } from "@stll/ui/button";',
  'import { ButtonFace } from "@stll/ui/control-face";',
  'import { Button as Action } from "@stll/ui/button";',
];

const source = (lines: readonly string[]) => [...IMPORTS, ...lines].join("\n");

const firstLine = IMPORTS.length + 1;

test("reports buttons stretched by a flex column or grid parent", async () => {
  expect(
    await lintSingleRule(
      RULE,
      source([
        '<div className="flex flex-col gap-3"><Button>Export</Button></div>;',
        '<div className={cn("flex flex-col", "gap-3", className)}><Button>Export</Button></div>;',
        "<div className={`grid gap-2`}><Button>Save</Button></div>;",
        '<div className="flex flex-col md:items-start"><Button>Export</Button></div>;',
        '<div className="grid md:justify-items-start"><Button>Save</Button></div>;',
        '<div className="flex flex-col"><ButtonFace size="sm" variant="outline" /></div>;',
        '<div className="flex flex-col"><Action>Export</Action></div>;',
        '<div className="flex flex-col">{ready && <Button>Export</Button>}</div>;',
        '<div className="flex flex-col"><Button className="md:w-auto">Export</Button></div>;',
        '<div className="flex flex-col"><Button className="w-auto">Export</Button></div>;',
        '<div className="flex flex-col"><Button size="touch">Export</Button></div>;',
        '<div className="flex flex-col"><Button className="justify-self-start">Export</Button></div>;',
        '<div className="grid"><Button className="self-start">Save</Button></div>;',
      ]),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual(Array.from({ length: 13 }, (_, index) => firstLine + index));
});

test("accepts buttons that size to their label or state their width", async () => {
  expect(
    await lintSingleRule(
      RULE,
      source([
        '<div className="flex flex-col items-start"><Button>Export</Button></div>;',
        '<div className="flex flex-col items-stretch"><Button>Export</Button></div>;',
        '<div className={cn("flex flex-col", "items-center")}><Button>Export</Button></div>;',
        '<div className={cn("flex flex-col", wide ? "items-stretch" : "items-start")}><Button>Export</Button></div>;',
        '<div className="grid justify-items-start"><Button>Save</Button></div>;',
        '<div className="grid place-items-center"><Button>Save</Button></div>;',
        '<div className="flex flex-col"><Button className="w-full">Export</Button></div>;',
        '<div className="flex flex-col"><Button className={cn("self-start", className)}>Export</Button></div>;',
        '<div className="grid"><Button className="justify-self-end">Save</Button></div>;',
        '<div className="grid"><Button className="place-self-start">Save</Button></div>;',
        '<div className="flex flex-col"><Button className="place-self-start">Export</Button></div>;',
        '<div className="flex flex-col"><Button className="flex-1">Export</Button></div>;',
        '<div className="flex flex-col"><Button size="row">Open</Button></div>;',
        '<div className="flex flex-col"><Button size="inline">more</Button></div>;',
        '<div className="flex flex-col"><Button size="inspector-row">Open</Button></div>;',
        '<div className="flex flex-col"><Button size="icon-sm" aria-label="Close" /></div>;',
        '<div className="flex flex-col"><Button layout="wrap">A long label</Button></div>;',
        '<div className="flex flex-col"><Button variant="plain">Open</Button></div>;',
        '<div className="flex gap-2"><Button>Save</Button></div>;',
        '<div className="flex-col"><Button>Save</Button></div>;',
        '<div className="md:flex md:flex-col"><Button>Save</Button></div>;',
        '<div className="md:grid"><Button>Save</Button></div>;',
        "<div className={classes}><Button>Save</Button></div>;",
        '<Stack className="flex flex-col"><Button>Save</Button></Stack>;',
        '<div className="flex flex-col"><OtherButton>Save</OtherButton></div>;',
        '<div className="flex flex-col"><span><Button>Save</Button></span></div>;',
      ]),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([]);
});

test("autofixes plain className strings with self-alignment", async () => {
  expect(
    await runSingleRule(
      RULE,
      source([
        '<div className="flex flex-col"><Button>Export</Button></div>;',
        '<div className="flex flex-col"><Button className="gap-1">Export</Button></div>;',
        "<div className=\"grid\"><Button className='gap-1'>Save</Button></div>;",
        '<div className="grid"><ButtonFace size="sm" /></div>;',
      ]),
      { sourcePath: "source.tsx", fix: true },
    ),
  ).toEqual({
    lines: [],
    source: source([
      '<div className="flex flex-col"><Button className="self-start">Export</Button></div>;',
      '<div className="flex flex-col"><Button className="gap-1 self-start">Export</Button></div>;',
      "<div className=\"grid\"><Button className='gap-1 justify-self-start'>Save</Button></div>;",
      '<div className="grid"><ButtonFace className="justify-self-start" size="sm" /></div>;',
    ]),
  });

  const nonMechanical = source([
    '<div className="flex flex-col"><Button className={cn("gap-1", className)}>Export</Button></div>;',
    '<div className="flex flex-col"><Button className={classes}>Export</Button></div>;',
    '<div className="flex flex-col"><Button {...props}>Export</Button></div>;',
    '<div className="flex flex-col"><Button className="gap-1" {...props}>Export</Button></div>;',
    '<div className="grid"><Button {...props} className="gap-1">Save</Button></div>;',
  ]);
  expect(
    await runSingleRule(RULE, nonMechanical, {
      sourcePath: "source.tsx",
      fix: true,
    }),
  ).toEqual({
    lines: [firstLine, firstLine + 1, firstLine + 2, firstLine + 3],
    source: nonMechanical.replace(
      '<Button {...props} className="gap-1">',
      '<Button {...props} className="gap-1 justify-self-start">',
    ),
  });
});
