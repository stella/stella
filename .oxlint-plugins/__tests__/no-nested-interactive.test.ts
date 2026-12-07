import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  lintSingleRule("no-nested-interactive", source, {
    sourcePath: "source.tsx",
  });

describe("no-nested-interactive", () => {
  test("reports a focusable link inside a button, the client header shape", async () => {
    expect(
      await lint(
        [
          "const page = <Button onClick={toggle}>",
          '  <span role="link" tabIndex={0}>{name}</span>',
          "</Button>;",
        ].join("\n"),
      ),
    ).toEqual([2]);
  });

  test("reports controls inside a role=button row and inside an anchor", async () => {
    expect(
      await lint(
        [
          "const page = <>",
          '  <div role="button" tabIndex={0}>',
          "    <Checkbox />",
          "  </div>",
          '  <Link to="/x">',
          "    <Button>Open</Button>",
          "  </Link>",
          "</>;",
        ].join("\n"),
      ),
    ).toEqual([3, 6]);
  });

  test("reaches content through map callbacks and ternaries", async () => {
    expect(
      await lint(
        [
          "const page = <Button>",
          "  {items.map((item) => <a href={item} />)}",
          "  {open ? <ExternalLink /> : null}",
          "</Button>;",
        ].join("\n"),
      ),
    ).toEqual([2, 3]);
  });

  test("an owner that renders a control is a control", async () => {
    expect(
      await lint(
        [
          "const page = <TooltipTrigger render={<Button />}>",
          '  <input type="text" />',
          "</TooltipTrigger>;",
        ].join("\n"),
      ),
    ).toEqual([2]);
  });

  test("reports a nested control once, at its owner", async () => {
    expect(
      await lint(
        [
          "const page = <MenuCheckboxItem>",
          '  <Button render={<Link to="/x" />} />',
          "</MenuCheckboxItem>;",
        ].join("\n"),
      ),
    ).toEqual([2]);
  });

  test("accepts siblings, render and asChild merges, and attributes", async () => {
    expect(
      await lint(
        [
          "const page = <>",
          '  <Button render={<Link to="/x" />}>Open</Button>',
          '  <SidebarMenuButton asChild><Link to="/x">Open</Link></SidebarMenuButton>',
          '  <div><Button onClick={toggle} /><Link to="/x" /></div>',
          '  <Button tooltip={<a href="/help" />}>Help</Button>',
          "  <Button><span tabIndex={-1} /><Icon /></Button>",
          "  <DictateButton><SendButton /></DictateButton>",
          "</>;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});
