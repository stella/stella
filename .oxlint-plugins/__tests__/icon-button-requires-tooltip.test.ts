import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("requires tooltips on icon controls including native aria labels", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      'const a = <Button><PlusIcon /></Button>;\nconst b = <button aria-label="Open"><PlusIcon /></button>;',
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([1, 2]);
});

test("does not count visually hidden text as a visible label", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      [
        'const a = <button><PlusIcon /><span className="sr-only">Open</span></button>;',
        'const b = <Button size="sm"><PlusIcon /><Label className="sr-only">Save</Label></Button>;',
      ].join("\n"),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([1, 2]);
});

test("checks icon sized render controls", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      'const a = <MenuTrigger render={<Button size="icon" />}><PlusIcon /></MenuTrigger>;',
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([1]);
});

test("accepts icon-size automatic tooltips, explicit tooltips and native titles", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      [
        'const a = <Button aria-label="Open" size="icon"><PlusIcon /></Button>;',
        'const b = <button title="Open"><PlusIcon /></button>;',
        'const c = <PopoverTrigger tooltip="Open"><PlusIcon /></PopoverTrigger>;',
        'const d = <MenuTrigger aria-label="Open" render={<Button size="icon-xs" />}><PlusIcon /></MenuTrigger>;',
        'const e = <Button aria-label="Open" size="sm" tooltip="Open"><PlusIcon /></Button>;',
      ].join("\n"),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([]);
});

// `Button` turns a label into a tooltip only at an icon size, and an overlay
// trigger never does; a size the rule cannot read is not proven an icon size.
test("a label is no tooltip where Button derives none", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      [
        'const a = <Button aria-label="Open"><PlusIcon /></Button>;',
        'const b = <Button aria-label="Open" size="sm"><PlusIcon /></Button>;',
        'const c = <PopoverTrigger aria-label="Open"><PlusIcon /></PopoverTrigger>;',
        'const d = <MenuTrigger aria-label="Open" render={<Button size="xs" />}><PlusIcon /></MenuTrigger>;',
        'const e = <Button aria-label="Open" size={size}><PlusIcon /></Button>;',
      ].join("\n"),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([1, 2, 3, 4, 5]);
});

test("counts a non-icon component as a possible visible label", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      'const a = <Button aria-label="Copy" size="sm"><CopyFeedback label="Copy" /><ChevronDownIcon /></Button>;',
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([]);
});

test("counts a loader as a glyph, never as a visible label", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      [
        'const a = <Button aria-label="Add" size="sm"><Loader variant="decorative" /><PlusIcon /></Button>;',
        'const b = <Button aria-label="Save" size="sm"><Loader label="Saving" /></Button>;',
        'const c = <Button size="sm"><Loader variant="decorative" />Save</Button>;',
      ].join("\n"),
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([1, 2]);
});

test("accepts tooltip ancestry and visible labels", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      "const a = <Tooltip><button><PlusIcon /></button></Tooltip>;\nconst b = <button><PlusIcon />Open</button>;\nconst c = <Button>{label}</Button>;",
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([]);
});

test("ignores noninteractive icons", async () => {
  expect(
    await lintSingleRule(
      "icon-button-requires-tooltip",
      "const a = <span><PlusIcon /></span>;",
      { sourcePath: "source.tsx" },
    ),
  ).toEqual([]);
});

const lintTooltipName = async (source: readonly string[]) =>
  await lintSingleRule("tooltip-is-not-a-name", source.join("\n"), {
    plugin: "icon-button-requires-tooltip",
    sourcePath: "source.tsx",
  });

test("tooltip content does not name the icon control it wraps", async () => {
  expect(
    await lintTooltipName([
      'const a = <Tooltip content="More" render={<MenuTrigger render={<Button size="icon-xs" />} />}><EllipsisIcon /></Tooltip>;',
      'const b = <Tooltip content="Close" render={<Button size="icon" />}><XIcon /></Tooltip>;',
      'const c = <Tooltip content="Close" render={<Button variant="ghost" />}><XIcon /></Tooltip>;',
      'const d = <TooltipTrigger render={<Button size="icon-xs" />}><XIcon /></TooltipTrigger>;',
      "const e = <TooltipTrigger><XIcon /></TooltipTrigger>;",
      'const f = <Tooltip content="Close" render={<span />}><Button size="icon"><XIcon /></Button></Tooltip>;',
      'const g = <Tooltip content="Back" render={<Button size="icon-xs"><MinimizeIcon /></Button>} />;',
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test("accepts a name on any element of the trigger", async () => {
  expect(
    await lintTooltipName([
      'const a = <Tooltip content="More" render={<MenuTrigger aria-label="More" render={<Button size="icon-xs" />} />}><EllipsisIcon /></Tooltip>;',
      'const b = <Tooltip content="More" render={<MenuTrigger render={<Button aria-labelledby="more" size="icon-xs" />} />}><EllipsisIcon /></Tooltip>;',
      'const c = <TooltipTrigger aria-label="Close" render={<Button size="icon-xs" />}><XIcon /></TooltipTrigger>;',
      'const d = <Tooltip content="Close" render={<span />}><Button aria-label="Close" size="icon"><XIcon /></Button></Tooltip>;',
      'const e = <Tooltip content="Open" render={<Button size="icon-sm" render={<a href="/x"><ExternalLinkIcon /><span className="sr-only">Open</span></a>} />} />;',
      'const f = <Tooltip content="Open" render={<Button size="icon"><OpenIcon /><span className="sr-only">{label}</span></Button>} />;',
    ]),
  ).toEqual([]);
});

// A visible label names the control, a non-interactive trigger has nothing to
// name, and a spread may carry the name.
test("ignores labelled, non-interactive and spread triggers", async () => {
  expect(
    await lintTooltipName([
      'const a = <Tooltip content="Save" render={<Button size="sm" />}><SaveIcon />Save</Tooltip>;',
      'const b = <Tooltip content="Synced" render={<span />}><CheckIcon /></Tooltip>;',
      'const c = <Tooltip content="Close" render={<Button size="icon" {...triggerProps} />}><XIcon /></Tooltip>;',
      'const d = <Tooltip content="Open" render={<Button size="icon" />}><CopyFeedback label="Copy" /></Tooltip>;',
      "const e = <TooltipRoot><XIcon /></TooltipRoot>;",
    ]),
  ).toEqual([]);
});

// `Button` turns its `aria-label` into the tooltip at an icon size, but a
// `tooltip` prop is never turned into a name.
test("a tooltip prop does not name the icon control that carries it", async () => {
  expect(
    await lintTooltipName([
      'const a = <Button size="icon-xs" tooltip="Print"><PrinterIcon /></Button>;',
      'const b = <Button disabledReason="Loading" size="icon" tooltip="Print"><PrinterIcon className="size-3.5" /></Button>;',
      'const c = <Button size="sm" tooltip="Add"><PlusIcon /></Button>;',
      'const d = <PopoverTrigger tooltip="Open"><PlusIcon /></PopoverTrigger>;',
      'const e = <MenuTrigger render={<Button size="icon-xs" tooltip="More" />}><EllipsisIcon /></MenuTrigger>;',
      'const f = <Button icon={<PlusIcon />} tooltip="Add" />;',
      'const g = <Button size="icon" tooltip="Close" />;',
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test("accepts a tooltip prop beside a name, a label or a spread", async () => {
  expect(
    await lintTooltipName([
      'const a = <Button aria-label="Print" size="icon-xs"><PrinterIcon /></Button>;',
      'const b = <Button aria-label="Search" size="icon" tooltip={<Shortcut keys="mod+k" />}><SearchIcon /></Button>;',
      'const c = <PopoverTrigger aria-label="Open" tooltip="Open"><PlusIcon /></PopoverTrigger>;',
      'const d = <MenuTrigger aria-label="More" render={<Button size="icon-xs" tooltip="More" />}><EllipsisIcon /></MenuTrigger>;',
      'const e = <Button size="sm" tooltip="Save the draft"><SaveIcon />Save</Button>;',
      'const f = <Button size="icon" tooltip="Close" {...closeProps}><XIcon /></Button>;',
      'const g = <Button size="icon" tooltip="Close"><XIcon /><span className="sr-only">Close</span></Button>;',
      'const h = <Button aria-labelledby="close" size="icon" tooltip="Close"><XIcon /></Button>;',
    ]),
  ).toEqual([]);
});

// A control inside a tooltip wrapper keeps the wrapper message, once.
test("reports a wrapped control that also carries a tooltip prop once", async () => {
  expect(
    await lintTooltipName([
      'const a = <Tooltip content="Close" render={<Button size="icon" tooltip="Close" />}><XIcon /></Tooltip>;',
      'const b = <Tooltip content="Close" render={<span />}><Button size="icon" tooltip="Close"><XIcon /></Button></Tooltip>;',
    ]),
  ).toEqual([1, 2]);
});
