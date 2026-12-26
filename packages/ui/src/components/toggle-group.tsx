"use client";

import { createContext, useContext, useMemo } from "react";
import type * as React from "react";

import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";

import { cn } from "../lib/utils";
import type { ButtonSize } from "./button";
import { Toggle, type ToggleProps } from "./toggle";
import {
  TOGGLE_GROUP_APPEARANCE_CLASS_NAMES,
  TOGGLE_GROUP_CLASS_NAME,
  TOGGLE_GROUP_ITEM_APPEARANCE_CLASS_NAMES,
  TOGGLE_GROUP_ITEM_CLASS_NAME,
} from "./toggle-group-classes";
import type { ToggleGroupAppearance } from "./toggle-group-classes";

type ToggleGroupLook = { appearance: ToggleGroupAppearance; size: ButtonSize };

const ToggleGroupLookContext = createContext<ToggleGroupLook>({
  appearance: "tray",
  size: "xs",
});

/**
 * A segmented control: a row of toggles in one tray, of which one (or, with
 * `multiple`, several) is on. Use it for view modes, density, and filter
 * tabs over a list; `Tabs` is for switching between panels of content.
 *
 * The chosen item is raised out of the tray, so the choice reads at a glance
 * and differs from the hover fill. Arrow keys move between items and the
 * group exposes the pressed state of each.
 *
 * Base UI lets the pressed item be clicked off, leaving no value. A control
 * that must always hold one ignores an empty change in `onValueChange`.
 */
const ToggleGroup = <Value extends string>({
  appearance = "tray",
  className,
  size = "xs",
  ...props
}: ToggleGroupProps<Value>) => {
  const look = useMemo(() => ({ appearance, size }), [appearance, size]);
  return (
    <ToggleGroupLookContext value={look}>
      <ToggleGroupPrimitive<Value>
        className={cn(
          TOGGLE_GROUP_CLASS_NAME,
          TOGGLE_GROUP_APPEARANCE_CLASS_NAMES[appearance],
          className,
        )}
        data-slot="toggle-group"
        {...props}
      />
    </ToggleGroupLookContext>
  );
};

/**
 * One choice in a `ToggleGroup`. It takes the group's size unless it names
 * its own (an icon item names an `icon-*` size and an `aria-label`, which
 * doubles as its tooltip).
 */
const ToggleGroupItem = <Value extends string>({
  className,
  size,
  variant = "muted",
  ...props
}: ToggleProps<Value>) => {
  const look = useContext(ToggleGroupLookContext);
  return (
    <Toggle<Value>
      className={cn(
        TOGGLE_GROUP_ITEM_CLASS_NAME,
        TOGGLE_GROUP_ITEM_APPEARANCE_CLASS_NAMES[look.appearance],
        className,
      )}
      data-slot="toggle-group-item"
      size={size ?? look.size}
      variant={variant}
      {...props}
    />
  );
};

type ToggleGroupProps<Value extends string> =
  ToggleGroupPrimitive.Props<Value> & {
    appearance?: ToggleGroupAppearance | undefined;
    /** The size every item takes unless it names its own. */
    size?: ButtonSize | undefined;
    children?: React.ReactNode;
  };

export { ToggleGroup, ToggleGroupItem };
export type { ToggleGroupProps };
