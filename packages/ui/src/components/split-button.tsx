"use client";

import type { ComponentProps, ReactNode } from "react";

import { cn } from "../lib/utils";
import { Button, BUTTON_CONTENT } from "./button";
import {
  SplitButtonChevron,
  splitButtonClasses,
  type SplitButtonSize,
} from "./control-face";
import { Menu, MenuTrigger } from "./menu";
import { Popover, PopoverTrigger } from "./popover";

type SplitButtonSharedProps = {
  menuLabel: string;
  primaryDescriptionId?: string;
  /** What the action does, where its visible text alone would surprise. */
  primaryTooltip?: string | undefined;
  menuDescriptionId?: string;
  onPrimaryClick: NonNullable<ComponentProps<typeof Button>["onClick"]>;
  menu: ReactNode;
  primaryDisabledReason?: string | undefined;
  /** The action is running: its loader shows and it takes no presses. */
  primaryLoading?: boolean | undefined;
  menuDisabled?: boolean;
  /**
   * Why the menu cannot open now. Supplied, the chevron stays focusable and
   * says why on its tooltip, as a disabled primary does.
   */
  menuDisabledReason?: string | undefined;
  className?: string;
} & (
  | { variant?: "outline"; size?: SplitButtonSize }
  /** Beside ghost buttons in a bar: the bar's own `sm` box, no outline. */
  | { variant: "ghost"; size?: never }
);

// Rich primary content names itself through `primaryLabel` and says what it
// shows: a glyph alone gets that name as its tooltip, visible text gets none.
type SplitButtonPrimary =
  | {
      children: ReactNode;
      primaryContent: (typeof BUTTON_CONTENT)[keyof typeof BUTTON_CONTENT];
      primaryLabel: string;
    }
  | { children: string; primaryContent?: never; primaryLabel?: never };

type SplitButtonProps = SplitButtonSharedProps &
  SplitButtonPrimary &
  (
    | {
        surface?: "menu";
        open?: ComponentProps<typeof Menu>["open"];
        onOpenChange?: ComponentProps<typeof Menu>["onOpenChange"];
      }
    | {
        surface: "popover";
        open?: ComponentProps<typeof Popover>["open"];
        onOpenChange?: ComponentProps<typeof Popover>["onOpenChange"];
      }
    | {
        /**
         * The caller places, focuses and closes `menu` itself, for a surface
         * that must leave the page's text selection alone.
         */
        surface: "hosted";
        open: boolean;
        onOpenChange: (open: boolean) => void;
      }
  );

/**
 * Two independent actions share quiet chrome; only the chevron opens the
 * secondary surface. The chrome is quiet, not the glyphs: both halves keep the
 * foreground colour of every other ghost button, so an enabled split button
 * never reads as disabled beside its neighbours.
 */
export const SplitButton = (props: SplitButtonProps) => {
  const {
    primaryLabel,
    menuLabel,
    primaryDescriptionId,
    menuDescriptionId,
    onPrimaryClick,
    children,
    menu,
    primaryDisabledReason,
    primaryLoading,
    menuDisabledReason,
    variant = "outline",
    size = "md",
    className,
  } = props;
  const classes = splitButtonClasses(variant, size);
  // Supplying a reason prop opts into focus retention as its value changes.
  const primaryState = Object.hasOwn(props, "primaryDisabledReason")
    ? {
        disabled: primaryDisabledReason !== undefined,
        disabledReason: primaryDisabledReason,
      }
    : {};
  const menuDisabled =
    props.menuDisabled === true || menuDisabledReason !== undefined;
  const triggerButton = (
    <Button
      className={classes.trigger}
      {...(Object.hasOwn(props, "menuDisabledReason")
        ? { disabled: menuDisabled, disabledReason: menuDisabledReason }
        : {})}
      size="sm"
      tooltip={menuLabel}
      variant="ghost"
    />
  );
  const renderControls = (trigger: ReactNode) => (
    <div
      className={cn(classes.root, className)}
      data-variant={variant}
      data-size={variant === "ghost" ? "sm" : size}
      data-slot="split-button"
    >
      <Button
        aria-describedby={primaryDescriptionId}
        aria-label={primaryLabel}
        className={classes.primary}
        {...primaryState}
        loading={primaryLoading === true}
        onClick={onPrimaryClick}
        size="sm"
        tooltip={
          props.primaryContent === BUTTON_CONTENT.icon
            ? primaryLabel
            : props.primaryTooltip
        }
        variant="ghost"
      >
        {children}
      </Button>
      {trigger}
    </div>
  );
  if (props.surface === "hosted") {
    const { onOpenChange, open } = props;
    return (
      <>
        {renderControls(
          <Button
            aria-describedby={menuDescriptionId}
            aria-expanded={open}
            aria-label={menuLabel}
            className={classes.trigger}
            data-popup-open={open ? "" : undefined}
            onClick={() => onOpenChange(!open)}
            size="sm"
            tooltip={menuLabel}
            variant="ghost"
          >
            <SplitButtonChevron />
          </Button>,
        )}
        {menu}
      </>
    );
  }
  if (props.surface === "popover") {
    return (
      <Popover onOpenChange={props.onOpenChange} open={props.open}>
        {renderControls(
          <PopoverTrigger
            aria-describedby={menuDescriptionId}
            aria-label={menuLabel}
            disabled={menuDisabled}
            render={triggerButton}
          >
            <SplitButtonChevron />
          </PopoverTrigger>,
        )}
        {menu}
      </Popover>
    );
  }
  return (
    <Menu onOpenChange={props.onOpenChange} open={props.open}>
      {renderControls(
        <MenuTrigger
          aria-describedby={menuDescriptionId}
          aria-label={menuLabel}
          disabled={menuDisabled}
          render={triggerButton}
        >
          <SplitButtonChevron />
        </MenuTrigger>,
      )}
      {menu}
    </Menu>
  );
};
