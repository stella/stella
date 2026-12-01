import type { ComponentProps, ReactElement, ReactNode } from "react";

import { ChevronsUpDownIcon, FilterIcon } from "../icons";
import { cn } from "../lib/utils";
import { ButtonFace } from "./control-face";
import {
  VIEW_FILTER_BUTTON,
  VIEW_FILTER_ICON_CLASS_NAME,
  VIEW_TOOLBAR_CHIP_ACTION,
  VIEW_TOOLBAR_CHIP_ICON_ACTION,
} from "./view-toolbar-classes";

/*
 * The view chrome's rows, apart from the controls that go in them: a loading
 * view drawn before the page mounts lays out the same row without loading a
 * button, and the controls that replace its faces land in the same boxes.
 * The faces of the filter controls (./view-toolbar.tsx) live here too.
 */

/**
 * The one row that holds a view switcher and its toolbar. It never wraps: at
 * any width the tabs and the controls share a single line, the tabs taking the
 * free space and scrolling, the toolbar keeping its place at the end.
 */
export const ViewChromeBar = ({
  className,
  ...props
}: ComponentProps<"div">) => (
  <div
    className={cn("flex min-w-0 flex-nowrap items-center border-b", className)}
    {...props}
  />
);

/**
 * Shared view controls, placed at the end of a `ViewChromeBar`. They stay on
 * one line and scroll horizontally once they outgrow half the row on a phone,
 * or two thirds of it from `md` up, so the tabs beside them always keep room
 * for a whole tab and scroll, and a control past the edge is scrolled to rather
 * than clipped.
 */
export const ViewToolbarChrome = ({
  className,
  ...props
}: ComponentProps<"div">) => (
  <div
    className={cn(
      "ms-auto flex max-w-1/2 min-w-0 shrink-0 [scrollbar-width:none] flex-nowrap items-center gap-1 overflow-x-auto px-2 py-1 [-ms-overflow-style:none] md:max-w-2/3 [&::-webkit-scrollbar]:hidden",
      className,
    )}
    {...props}
  />
);

/** The face of `ViewFilterButton` (./view-toolbar.tsx), for a loading view. */
export const ViewFilterButtonFace = () => (
  <ButtonFace
    size={VIEW_FILTER_BUTTON.size}
    variant={VIEW_FILTER_BUTTON.variant}
  >
    <FilterIcon className={VIEW_FILTER_ICON_CLASS_NAME} />
  </ButtonFace>
);

/** The shared border, surface and height around a toolbar chip's actions. */
export const ViewToolbarChip = ({ children }: { children: ReactNode }) => (
  <span
    className="bg-muted/50 inline-flex shrink-0 items-center rounded-md border"
    data-slot="view-toolbar-chip"
  >
    {children}
  </span>
);

export const ViewToolbarChipSelectIcon = () => (
  <span
    aria-hidden="true"
    className="text-muted-foreground flex"
    data-slot="view-toolbar-chip-select-icon"
  >
    <ChevronsUpDownIcon />
  </span>
);

/** A chip's loaded dimensions before its actions and labels are ready. */
export const ViewToolbarChipFace = ({
  children,
  className,
  endIcon,
  showSelectIcon = false,
}: {
  children: ReactNode;
  className?: string;
  endIcon?: ReactElement;
  showSelectIcon?: boolean;
}) => (
  <ViewToolbarChip>
    <ButtonFace
      {...VIEW_TOOLBAR_CHIP_ACTION}
      className={cn(VIEW_TOOLBAR_CHIP_ACTION.className, className)}
    >
      {children}
      {showSelectIcon && <ViewToolbarChipSelectIcon />}
    </ButtonFace>
    {endIcon !== undefined && (
      <ButtonFace {...VIEW_TOOLBAR_CHIP_ICON_ACTION}>{endIcon}</ButtonFace>
    )}
  </ViewToolbarChip>
);

/** The loading face of a filter chip. */
export const ViewFilterChipFace = ({ children }: { children: ReactNode }) => (
  <ViewToolbarChipFace>{children}</ViewToolbarChipFace>
);
