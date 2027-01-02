"use client";

import type * as React from "react";

import { Menu as MenuPrimitive } from "@base-ui/react/menu";

import { ChevronRightIcon } from "../icons";
import { menuFinalFocus } from "../lib/menu-final-focus";
import { OVERLAY_LAYER_CLASS_NAMES } from "../lib/overlay-layer";
import { TOUCH_TARGET_CLASS } from "../lib/touch-target";
import { cn } from "../lib/utils";
import { COMPOSER_PICKER_TRIGGER_CLASS } from "./composer-tokens";
import { DirectionalIcon } from "./directional-icon";
import { Kbd } from "./kbd";
import { SWITCH_THUMB_POSITION_CLASS_NAME } from "./toggle-classes";
import { renderTooltipTrigger } from "./tooltip-trigger-helper";

const MenuCreateHandle = MenuPrimitive.createHandle;

const Menu = MenuPrimitive.Root;

const MenuPortal = MenuPrimitive.Portal;

function MenuTrigger({
  appearance = "default",
  className,
  tooltip,
  ...props
}: MenuPrimitive.Trigger.Props & {
  appearance?: "default" | "caption";
  tooltip?: React.ReactNode;
}) {
  const appearanceClassName =
    appearance === "caption"
      ? cn(COMPOSER_PICKER_TRIGGER_CLASS, "relative", TOUCH_TARGET_CLASS)
      : undefined;
  return renderTooltipTrigger({
    tooltip,
    trigger: (
      <MenuPrimitive.Trigger
        className={
          typeof className === "function"
            ? (state) => cn(appearanceClassName, className(state))
            : cn(appearanceClassName, className)
        }
        data-slot="menu-trigger"
        nativeButton
        {...props}
      />
    ),
  });
}

// Cursor-anchored menus are opened by a visible row or control. Their required
// trigger registration must never become a second keyboard or accessibility target.
const MenuAnchor = () => (
  <MenuPrimitive.Trigger
    aria-hidden="true"
    data-slot="menu-anchor"
    nativeButton={false}
    render={<span hidden />}
    tabIndex={-1}
  />
);

const MenuPopup = ({
  children,
  className,
  sideOffset = 4,
  align,
  alignOffset,
  side = "bottom",
  anchor,
  collisionAvoidance,
  finalFocus,
  header,
  viewportClassName,
  ...props
}: MenuPrimitive.Popup.Props & {
  /** Content pinned above the scrolling list, such as a search field. It sits
   *  outside the list, so a row scrolled into view can never hide under it. */
  header?: React.ReactNode;
  /** Classes for the scrolling list inside the popup, e.g. a lower height
   *  cap for a long searchable list. */
  viewportClassName?: string;
  align?: MenuPrimitive.Positioner.Props["align"];
  sideOffset?: MenuPrimitive.Positioner.Props["sideOffset"];
  alignOffset?: MenuPrimitive.Positioner.Props["alignOffset"];
  side?: MenuPrimitive.Positioner.Props["side"];
  anchor?: MenuPrimitive.Positioner.Props["anchor"];
  collisionAvoidance?: MenuPrimitive.Positioner.Props["collisionAvoidance"];
}) => (
  <MenuPrimitive.Portal>
    <MenuPrimitive.Positioner
      align={align ?? (anchor ? "start" : "center")}
      alignOffset={alignOffset}
      anchor={anchor}
      collisionAvoidance={collisionAvoidance}
      className={OVERLAY_LAYER_CLASS_NAMES.popup}
      data-slot="menu-positioner"
      side={side}
      sideOffset={sideOffset}
    >
      <MenuPrimitive.Popup
        className={cn(
          "bg-popover shadow-popup before:shadow-edge relative flex max-h-(--available-height) origin-(--transform-origin) flex-col rounded-lg border outline-none not-dark:bg-clip-padding not-[class*='w-']:min-w-32 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] focus:outline-none",
          className,
        )}
        data-slot="menu-popup"
        finalFocus={menuFinalFocus(finalFocus)}
        {...props}
      >
        {header}
        <div
          className={cn(
            "min-h-0 w-full flex-1 overflow-y-auto overscroll-contain p-1",
            viewportClassName,
          )}
        >
          {children}
        </div>
      </MenuPrimitive.Popup>
    </MenuPrimitive.Positioner>
  </MenuPrimitive.Portal>
);

const MenuGroup = (props: MenuPrimitive.Group.Props) => (
  <MenuPrimitive.Group data-slot="menu-group" {...props} />
);

const MENU_ITEM_CLASS_NAME =
  "text-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground data-[variant=destructive]:text-destructive-foreground flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-64 data-inset:ps-8 sm:min-h-7 sm:text-sm pointer-coarse:min-h-11 [&>svg]:pointer-events-none [&>svg]:-mx-0.5 [&>svg]:shrink-0 [&>svg:not([class*='opacity-'])]:opacity-80 [&>svg:not([class*='size-'])]:size-4.5 sm:[&>svg:not([class*='size-'])]:size-4";

const MenuItem = ({
  className,
  inset,
  variant = "default",
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) => (
  <MenuPrimitive.Item
    className={cn(MENU_ITEM_CLASS_NAME, className)}
    data-inset={inset}
    data-slot="menu-item"
    data-variant={variant}
    {...props}
  />
);

/**
 * A menu row that navigates: an `<a>` with the item's look, so it opens in a
 * new tab on a modified click, shows its URL on hover and is announced as a
 * link. Use it for "Open in new tab", "View invoice", help pages; a `MenuItem`
 * with an `onClick` that navigates loses all of that. Pass a router link
 * through `render` to keep client-side navigation.
 */
const MenuLinkItem = ({
  className,
  inset,
  ...props
}: MenuPrimitive.LinkItem.Props & {
  inset?: boolean;
}) => (
  <MenuPrimitive.LinkItem
    className={cn(MENU_ITEM_CLASS_NAME, className)}
    data-inset={inset}
    data-slot="menu-link-item"
    {...props}
  />
);

const MenuCheckboxItem = ({
  className,
  children,
  checked,
  variant = "default",
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  variant?: "default" | "switch";
}) => (
  <MenuPrimitive.CheckboxItem
    checked={checked}
    className={cn(
      "text-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground grid min-h-8 cursor-pointer items-center gap-2 rounded-sm py-1 ps-2 text-base outline-none in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] data-disabled:pointer-events-none data-disabled:opacity-64 sm:min-h-7 sm:text-sm pointer-coarse:min-h-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4",
      variant === "switch"
        ? "grid-cols-[1fr_auto] gap-4 pe-1.5"
        : "grid-cols-[1rem_minmax(0,1fr)] pe-4",
      className,
    )}
    data-slot="menu-checkbox-item"
    {...props}
  >
    {variant === "switch" ? (
      <>
        <span className="col-start-1 flex min-w-0 items-center gap-2 [&>svg]:-mx-0.5 [&>svg:not([class*='opacity-'])]:opacity-80">
          {children}
        </span>
        <MenuPrimitive.CheckboxItemIndicator
          className="focus-visible:ring-ring focus-visible:ring-offset-background data-checked:bg-primary data-unchecked:bg-input inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 items-center rounded-full p-px inset-shadow-[0_1px_--theme(--color-black/4%)] outline-none [--thumb-size:--spacing(4)] focus-visible:ring-2 focus-visible:ring-offset-1 data-checked:[--switch-thumb-offset:calc(var(--thumb-size)-4px)] data-disabled:opacity-64 data-unchecked:[--switch-thumb-offset:0px] sm:[--thumb-size:--spacing(3)]"
          keepMounted
        >
          {/* A press stretches the thumb into the track: from its
              inline-start edge while off, its inline-end edge while on. */}
          <span
            className={cn(
              "bg-background pointer-events-none block aspect-square h-full rounded-(--thumb-size) shadow-sm/5 will-change-transform [transition:translate_.15s,scale_.1s_.1s,transform-origin_.15s] in-[[data-slot=menu-checkbox-item]:active]:rounded-[var(--thumb-size)/calc(var(--thumb-size)*1.10)] in-[[data-slot=menu-checkbox-item]:active]:not-data-disabled:scale-x-110 ltr:origin-left in-[[data-slot=menu-checkbox-item][data-checked]]:ltr:origin-right rtl:origin-right in-[[data-slot=menu-checkbox-item][data-checked]]:rtl:origin-left",
              SWITCH_THUMB_POSITION_CLASS_NAME,
            )}
            data-slot="menu-switch-thumb"
          />
        </MenuPrimitive.CheckboxItemIndicator>
      </>
    ) : (
      <>
        <MenuPrimitive.CheckboxItemIndicator className="col-start-1">
          <svg
            fill="none"
            height="24"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            viewBox="0 0 24 24"
            width="24"
            xmlns="http://www.w3.org/2000/svg"
          >
            <title>Selected</title>
            <path d="M5.252 12.7 10.2 18.63 18.748 5.37" />
          </svg>
        </MenuPrimitive.CheckboxItemIndicator>
        <span className="col-start-2 min-w-0">{children}</span>
      </>
    )}
  </MenuPrimitive.CheckboxItem>
);

// Spelled out because `RadioGroup.Props` is generic only from Base UI 1.10, and
// the peer range starts at 1.7. Use `RadioGroup.Props<Value>` once it moves.
type MenuRadioGroupProps<Value> = Omit<
  MenuPrimitive.RadioGroup.Props,
  "defaultValue" | "onValueChange" | "value"
> & {
  defaultValue?: Value | undefined;
  onValueChange?:
    | ((
        value: Value,
        eventDetails: MenuPrimitive.RadioGroup.ChangeEventDetails,
      ) => void)
    | undefined;
  value?: Value | undefined;
};

/** `onValueChange` receives the type of `value`: give every item one of them. */
const MenuRadioGroup = <Value,>(props: MenuRadioGroupProps<Value>) => (
  <MenuPrimitive.RadioGroup data-slot="menu-radio-group" {...props} />
);

/**
 * A radio choice in a menu. `segment` lays the choices of a group out as one
 * segmented control: the parent places them side by side, the chosen one is
 * raised, and no check mark is drawn.
 */
const MenuRadioItem = ({
  className,
  children,
  indicator = "check",
  appearance = "row",
  ...props
}: MenuPrimitive.RadioItem.Props & {
  indicator?: "check" | "none";
  appearance?: "row" | "segment";
}) => (
  <MenuPrimitive.RadioItem
    className={cn(
      appearance === "segment"
        ? "text-muted-foreground aria-checked:bg-background aria-checked:text-foreground justify-center aria-checked:shadow-xs"
        : "text-foreground",
      "data-highlighted:bg-accent data-highlighted:text-accent-foreground min-h-8 cursor-pointer items-center gap-2 rounded-sm py-1 text-base outline-none in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] data-disabled:pointer-events-none data-disabled:opacity-64 sm:min-h-7 sm:text-sm pointer-coarse:min-h-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4",
      indicator === "check" && appearance === "row"
        ? "grid grid-cols-[1rem_minmax(0,1fr)] ps-2 pe-4"
        : "flex px-2",
      className,
    )}
    data-slot="menu-radio-item"
    {...props}
  >
    {indicator === "check" && appearance === "row" ? (
      <>
        <MenuPrimitive.RadioItemIndicator className="col-start-1">
          <svg
            fill="none"
            height="24"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            viewBox="0 0 24 24"
            width="24"
            xmlns="http://www.w3.org/2000/svg"
          >
            <title>Selected</title>
            <path d="M5.252 12.7 10.2 18.63 18.748 5.37" />
          </svg>
        </MenuPrimitive.RadioItemIndicator>
        <span className="col-start-2 min-w-0">{children}</span>
      </>
    ) : (
      children
    )}
  </MenuPrimitive.RadioItem>
);

const MenuGroupLabel = ({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean;
}) => (
  <MenuPrimitive.GroupLabel
    className={cn(
      "text-muted-foreground px-2 py-1.5 text-xs font-medium data-inset:ps-9 sm:data-inset:ps-8",
      className,
    )}
    data-inset={inset}
    data-slot="menu-label"
    {...props}
  />
);

const MenuSeparator = ({
  className,
  ...props
}: MenuPrimitive.Separator.Props) => (
  <MenuPrimitive.Separator
    className={cn("bg-border mx-2 my-1 h-px", className)}
    data-slot="menu-separator"
    {...props}
  />
);

/**
 * The shortcut at the end of a menu row. Pass `keys` (`["mod", "K"]`) to have
 * it spelled for the reader's platform; see `Kbd`. It is the `plain` `Kbd`,
 * with no key-cap box, which would crowd a row of labels.
 */
const MenuShortcut = ({
  className,
  ...props
}: Omit<React.ComponentProps<typeof Kbd>, "variant">) => (
  <Kbd
    className={cn("ms-auto", className)}
    data-slot="menu-shortcut"
    {...props}
    variant="plain"
  />
);

const MenuSub = (props: MenuPrimitive.SubmenuRoot.Props) => (
  <MenuPrimitive.SubmenuRoot data-slot="menu-sub" {...props} />
);

const MenuSubTrigger = ({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean;
}) => (
  <MenuPrimitive.SubmenuTrigger
    className={cn(
      "text-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground data-popup-open:bg-accent data-popup-open:text-accent-foreground flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-inset:ps-8 sm:min-h-7 sm:text-sm pointer-coarse:min-h-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='ms-auto'])]:-mx-0.5 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4",
      className,
    )}
    data-inset={inset}
    data-slot="menu-sub-trigger"
    {...props}
  >
    {children}
    <DirectionalIcon
      className="ms-auto -me-0.5 opacity-80"
      icon={ChevronRightIcon}
    />
  </MenuPrimitive.SubmenuTrigger>
);

const MenuSubPopup = ({
  className,
  sideOffset = 0,
  alignOffset,
  align = "start",
  ...props
}: MenuPrimitive.Popup.Props & {
  header?: React.ReactNode;
  viewportClassName?: string;
  align?: MenuPrimitive.Positioner.Props["align"];
  sideOffset?: MenuPrimitive.Positioner.Props["sideOffset"];
  alignOffset?: MenuPrimitive.Positioner.Props["alignOffset"];
}) => {
  const defaultAlignOffset = align !== "center" ? -5 : undefined;

  return (
    <MenuPopup
      align={align}
      alignOffset={alignOffset ?? defaultAlignOffset}
      className={className}
      data-slot="menu-sub-content"
      side="inline-end"
      sideOffset={sideOffset}
      {...props}
    />
  );
};

export {
  MenuAnchor,
  MenuCreateHandle,
  MenuCreateHandle as DropdownMenuCreateHandle,
  Menu,
  Menu as DropdownMenu,
  MenuPortal,
  MenuPortal as DropdownMenuPortal,
  MenuTrigger,
  MenuTrigger as DropdownMenuTrigger,
  MenuPopup,
  MenuPopup as DropdownMenuContent,
  MenuGroup,
  MenuGroup as DropdownMenuGroup,
  MenuItem,
  MenuItem as DropdownMenuItem,
  MenuCheckboxItem,
  MenuCheckboxItem as DropdownMenuCheckboxItem,
  MenuRadioGroup,
  MenuRadioGroup as DropdownMenuRadioGroup,
  MenuRadioItem,
  MenuRadioItem as DropdownMenuRadioItem,
  MenuGroupLabel,
  MenuGroupLabel as DropdownMenuLabel,
  MenuSeparator,
  MenuSeparator as DropdownMenuSeparator,
  MenuShortcut,
  MenuShortcut as DropdownMenuShortcut,
  MenuLinkItem,
  MenuLinkItem as DropdownMenuLinkItem,
  MenuSub,
  MenuSub as DropdownMenuSub,
  MenuSubTrigger,
  MenuSubTrigger as DropdownMenuSubTrigger,
  MenuSubPopup,
  MenuSubPopup as DropdownMenuSubContent,
};
