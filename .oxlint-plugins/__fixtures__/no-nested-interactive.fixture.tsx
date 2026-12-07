// Passive regression fixture for `no-nested-interactive/no-nested-interactive`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines marked
// `expect-clean` must keep passing.

import { Link } from "@tanstack/react-router";
import type { ComponentProps, ReactNode } from "react";

import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { MenuLinkItem } from "@stll/ui/menu";
import { PopoverTrigger } from "@stll/ui/popover";
import { PreviewCardTrigger } from "@stll/ui/preview-card";
import { TooltipTrigger } from "@stll/ui/tooltip";

const OpenButton = ({ children }: { children: ReactNode }) => (
  <Button>{children}</Button>
);

/** A host the jsx-a11y rules cannot see into, so only this rule judges it. */
const Box = (props: ComponentProps<"span">) => <span {...props} />;

export const _flagged = ({
  items,
  name,
  toggle,
}: {
  items: readonly string[];
  name: string;
  toggle: () => void;
}) => (
  <>
    <Button onClick={toggle}>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <span role="link" tabIndex={0}>
        {name}
      </span>
    </Button>
    <a href="/matters">
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <Button>{name}</Button>
    </a>
    <div role="button" tabIndex={0}>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <Checkbox checked={false} />
    </div>
    <Button>
      {items.map((item) => (
        // oxlint-disable-next-line no-nested-interactive/no-nested-interactive
        <Link key={item} to="/matters">
          {item}
        </Link>
      ))}
    </Button>
    <TooltipTrigger render={<Button />}>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <OpenButton>{name}</OpenButton>
    </TooltipTrigger>
    <Button>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <Box tabIndex={name.length > 0 ? 0 : -1}>{name}</Box>
    </Button>
    <PreviewCardTrigger render={name.length > 0 ? <Button /> : <div />}>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <a href="/matters">{name}</a>
    </PreviewCardTrigger>
    <PopoverTrigger>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <Link to="/matters">{name}</Link>
    </PopoverTrigger>
    <MenuLinkItem>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <Button onClick={toggle}>{name}</Button>
    </MenuLinkItem>
    <Button>
      {/* oxlint-disable-next-line no-nested-interactive/no-nested-interactive */}
      <Box {...{ "data-row": name }} onClick={toggle} />
    </Button>
  </>
);

export const _allowed = ({
  name,
  toggle,
}: {
  name: string;
  toggle: () => void;
}) => (
  <>
    {/* expect-clean: no-nested-interactive/no-nested-interactive */}
    <Button render={<Link to="/matters" />}>{name}</Button>
    <div className="flex">
      <Button onClick={toggle}>{name}</Button>
      {/* expect-clean: no-nested-interactive/no-nested-interactive */}
      <Link to="/matters">{name}</Link>
    </div>
    <Button onClick={toggle}>
      {/* expect-clean: no-nested-interactive/no-nested-interactive */}
      <span tabIndex={-1}>{name}</span>
    </Button>
    {/* expect-clean: no-nested-interactive/no-nested-interactive */}
    <Button tooltip={<a href="/help">{name}</a>}>{name}</Button>
    <div role="tree">
      <div aria-selected={false} role="treeitem">
        {name}
        <div role="group">
          {/* expect-clean: no-nested-interactive/no-nested-interactive */}
          <div aria-selected={false} role="treeitem">
            {name}
          </div>
        </div>
      </div>
    </div>
  </>
);
