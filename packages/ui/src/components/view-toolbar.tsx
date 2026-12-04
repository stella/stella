import type { ComponentProps } from "react";

import { Select as SelectPrimitive } from "@base-ui/react/select";

import { FilterIcon } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { ViewToolbarChipSelectIcon } from "./view-toolbar-chip-icon";
import {
  VIEW_FILTER_BUTTON,
  VIEW_FILTER_ICON_CLASS_NAME,
  VIEW_TOOLBAR_CHIP_ACTION,
} from "./view-toolbar-classes";
import { ViewToolbarChip } from "./view-toolbar-shell";

export { ViewChromeBar, ViewToolbarChrome } from "./view-toolbar-shell";

type ViewFilterButtonProps = Omit<
  ComponentProps<typeof Button>,
  "children" | "size" | "variant" | "aria-label" | "title"
> & {
  label: string;
};

export const ViewFilterButton = ({
  label,
  ...props
}: ViewFilterButtonProps) => (
  <Button
    {...props}
    aria-label={label}
    size={VIEW_FILTER_BUTTON.size}
    title={label}
    variant={VIEW_FILTER_BUTTON.variant}
  >
    <FilterIcon className={VIEW_FILTER_ICON_CLASS_NAME} />
  </Button>
);

type ViewToolbarChipButtonProps = Omit<
  ComponentProps<typeof Button>,
  "size" | "variant"
>;

const renderChipButton = ({
  className,
  ...props
}: ComponentProps<typeof Button>) => (
  <Button
    {...props}
    className={cn(VIEW_TOOLBAR_CHIP_ACTION.className, className)}
    size={VIEW_TOOLBAR_CHIP_ACTION.size}
    variant={VIEW_TOOLBAR_CHIP_ACTION.variant}
  />
);

export const ViewToolbarChipButton = (props: ViewToolbarChipButtonProps) =>
  renderChipButton(props);

export const ViewFilterChip = (props: ViewToolbarChipButtonProps) => (
  <ViewToolbarChip>{renderChipButton(props)}</ViewToolbarChip>
);

export const ViewToolbarSelectTrigger = ({
  children,
  ...props
}: Omit<SelectPrimitive.Trigger.Props, "render">) => (
  <ViewToolbarChip>
    <SelectPrimitive.Trigger
      {...props}
      data-slot="select-trigger"
      render={<ViewToolbarChipButton />}
    >
      {children}
      <ViewToolbarChipSelectIcon />
    </SelectPrimitive.Trigger>
  </ViewToolbarChip>
);
