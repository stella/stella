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

  test("an icon named for a link is no control when it comes from an icon module", async () => {
    expect(
      await lint(
        [
          'import { ExternalLink } from "lucide-react";',
          'import { ArrowLink as Arrow, OpenButton } from "@stll/ui/icons";',
          "const page = <Button>",
          "  <ExternalLink />",
          "  <OpenButton />",
          "  <PlainLink />",
          "</Button>;",
        ].join("\n"),
      ),
    ).toEqual([6]);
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
          "  <TooltipTrigger render={<span />}><Button /></TooltipTrigger>",
          "  <ContextMenuTrigger><Button /></ContextMenuTrigger>",
          "  <Button><span {...rest} /></Button>",
          '  <div role="treeitem"><div role="group"><div role="treeitem" /></div></div>',
          "</>;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
  test("an owner is a control when any branch of its render is one", async () => {
    expect(
      await lint(
        [
          "const page = <>",
          "  <PreviewCardTrigger render={open ? <Button /> : <div />}>",
          '    <a href="/x" />',
          "  </PreviewCardTrigger>",
          '  <Tooltip render={ready && <Button />}><Link to="/x" /></Tooltip>',
          "</>;",
        ].join("\n"),
      ),
    ).toEqual([3, 5]);
  });

  test("a trigger with no render, a link item and a named wrapper are controls", async () => {
    expect(
      await lint(
        [
          "const page = <>",
          '  <PopoverTrigger><Link to="/x" /></PopoverTrigger>',
          '  <TooltipTrigger><a href="/x" /></TooltipTrigger>',
          "  <MenuLinkItem><Button /></MenuLinkItem>",
          "  <DictateButton><SendButton /></DictateButton>",
          "</>;",
        ].join("\n"),
      ),
    ).toEqual([2, 3, 4, 5]);
  });

  test("an element whose role a spread hides is a control when it handles a press", async () => {
    expect(
      await lint(
        [
          "const page = <Button>",
          "  <span {...rest} onClick={open} />",
          "</Button>;",
        ].join("\n"),
      ),
    ).toEqual([2]);
  });

  test("a tree item holds tree items, but no other control", async () => {
    expect(
      await lint(
        [
          '<div role="treeitem">',
          '  <div role="group"><div role="treeitem" /></div>',
          "  <Button />",
          "</div>;",
        ].join("\n"),
      ),
    ).toEqual([3]);
  });

  test("a tree item exempts only when every role it can take is treeitem", async () => {
    expect(
      await lint(
        [
          '<div role={tree ? "treeitem" : "button"}>',
          '  <div role="treeitem" />',
          "</div>;",
          '<div role={tree ? "treeitem" : other}>',
          '  <div role="treeitem" />',
          "</div>;",
        ].join("\n"),
      ),
    ).toEqual([2, 5]);
  });

  test("an owner is the control its render function or asChild child is", async () => {
    expect(
      await lint(
        [
          "const fn = <Button>",
          '  <Foo render={(p) => <a {...p} href="/x" />} />',
          "</Button>;",
          "const block = <Button>",
          "  <Foo",
          "    render={(p) => {",
          '      return <a {...p} href="/x" />;',
          "    }}",
          "  />",
          "</Button>;",
          "const child = <Button>",
          '  <Foo asChild>{c ? <a href="/x" /> : <span />}</Foo>',
          "</Button>;",
          "const plain = <Button>",
          "  <Foo render={(p) => <span {...p} />} />",
          "  <Foo asChild><span /></Foo>",
          "</Button>;",
        ].join("\n"),
      ),
    ).toEqual([2, 5, 12]);
  });

  test("a render or asChild owner holds everything inside its merged element", async () => {
    expect(
      await lint(
        [
          "const page = <>",
          '  <PopoverTrigger render={<div><Link to="/x" /></div>} />',
          '  <SidebarMenuButton asChild role="button" onClick={toggle}>',
          '    <span><Link to="/x" /></span>',
          "  </SidebarMenuButton>",
          "</>;",
        ].join("\n"),
      ),
    ).toEqual([2, 4]);
  });

  test("what a render function returns is the owner's control, not its content", async () => {
    expect(
      await lint(
        [
          "const field = <Field.Input render={(props) => <input {...props} />} />;",
          "const block = <Field.Input",
          "  render={(props) => {",
          '    return <input {...props} role="spinbutton" />;',
          "  }}",
          "/>;",
          "const nested = <Field.Input",
          '  render={(props) => <div {...props}><a href="/x" /></div>}',
          "/>;",
        ].join("\n"),
      ),
    ).toEqual([8]);
  });

  test("each branch of a conditional asChild child is the owner's control", async () => {
    expect(
      await lint(
        [
          "const page = <SidebarMenuButton asChild>",
          '  {open ? <Link to="/a" /> : <Link to="/b" />}',
          "</SidebarMenuButton>;",
          "const mapped = <SidebarMenuButton asChild>",
          "  {items.map((item) => <Link to={item} />)}",
          "</SidebarMenuButton>;",
        ].join("\n"),
      ),
    ).toEqual([5]);
  });
});
