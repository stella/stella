"use client";

import type { ComponentProps, ReactNode, Ref } from "react";

import { BidiText } from "@stll/ui/bidi-text";
import type { InlineDirection } from "@stll/ui/inline-reorder";
import { TOOLBAR_ROW_HEIGHT, TOOLBAR_ROW_TEXT } from "@stll/ui/layout-tokens";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";
import { TRUNCATED_TEXT_LINES_CLASS } from "@stll/ui/truncated-text-face";
import { cn } from "@stll/ui/utils";

export type WorkspaceViewSwitcherItem = {
  id: string;
  name: string;
  namePlaceholder?: string | undefined;
};

export type WorkspaceViewStripProps = {
  activeViewId: string;
  ariaLabel: string;
  /** The strip's reading direction; the document's when left out. */
  direction?: InlineDirection | undefined;
  addControl?: ReactNode;
  addControlRef?: Ref<HTMLDivElement>;
  /**
   * Drawn beside the tabs and add control: the menu that holds
   * the views the strip has no room for, and the copy it measures them by.
   */
  overflowControl?: ReactNode;
  onViewChange?: (viewId: string) => void;
  /**
   * The row the tabs and the overflow control share: its width is the room
   * the switcher fits tabs into, and it is the drop target around them.
   */
  stripRef?: Ref<HTMLDivElement>;
  children: ReactNode;
};

/**
 * The saved-view strip without behaviour: one toolbar row of underline tabs,
 * the add control beside the last tab and the overflow menu for views with
 * no room. `WorkspaceViewSwitcher` renders its tabs
 * inside it; a loading view renders `WorkspaceViewSwitcherFace` in the same
 * strip, so the row does not move when the switcher takes over.
 *
 * The tabs never scroll: the switcher moves the views that do not fit into
 * the overflow menu, so no divider is needed to set the add control apart
 * from a scrolling strip.
 *
 * Everything in the row sits on the row's centre line: the tab labels, the
 * active tab's actions, the overflow menu and the add control, and the
 * toolbar controls beside the strip. Nothing is nudged off it, so a control
 * added anywhere in the row lines up by `items-center` alone.
 */
export const WorkspaceViewStrip = ({
  activeViewId,
  ariaLabel,
  direction,
  addControl,
  addControlRef,
  overflowControl,
  onViewChange,
  stripRef,
  children,
}: WorkspaceViewStripProps) => (
  <div
    // The strip is one toolbar row, the same height as the top bar above
    // it and a kanban column header below it, whatever the tabs render.
    className={cn(
      "flex min-w-0 flex-1 items-center gap-1 px-2",
      TOOLBAR_ROW_HEIGHT,
    )}
    data-slot="workspace-view-switcher"
    dir={direction}
  >
    <div
      className="relative flex h-full min-w-0 flex-1 items-center gap-0.5"
      ref={stripRef}
    >
      <Tabs
        className="h-full min-w-0 gap-0"
        onValueChange={(value) => {
          if (typeof value === "string") {
            onViewChange?.(value);
          }
        }}
        value={activeViewId}
      >
        <TabsList
          aria-label={ariaLabel}
          className="h-full data-[orientation=horizontal]:py-0"
          variant="underline"
        >
          {children}
        </TabsList>
      </Tabs>
      {addControl === null || addControl === undefined ? null : (
        <div className="flex shrink-0 items-center" ref={addControlRef}>
          {addControl}
        </div>
      )}
      {overflowControl}
    </div>
  </div>
);

/**
 * Whose action menu a tab keeps room for at its end: its own, one that
 * another tab of the strip carries (the active tab's menu, which moves with
 * it), or none.
 */
export type WorkspaceViewTabActionSpace = "own" | "shared" | "none";

/**
 * From `sm` up every tab keeps room for a menu that moves with the active
 * tab, so the strip stays still as it moves. On a phone that room is a wide
 * gap after every other tab, so there only the tab carrying the menu has it.
 */
const WORKSPACE_VIEW_TAB_ACTION_SPACE_CLASS = {
  own: "pe-6.5",
  shared: "sm:pe-6.5",
  none: undefined,
} as const satisfies Record<WorkspaceViewTabActionSpace, string | undefined>;

/** The action space of a tab, given whether it or any tab carries a menu. */
export const workspaceViewTabActionSpace = (
  hasMenu: boolean,
  stripHasMenu: boolean,
): WorkspaceViewTabActionSpace => {
  if (hasMenu) {
    return "own";
  }
  return stripHasMenu ? "shared" : "none";
};

export type WorkspaceViewTabFaceProps = Omit<
  ComponentProps<typeof TabsTab>,
  "className"
> & {
  actionSpace: WorkspaceViewTabActionSpace;
};

/**
 * One view's tab, sized the same with or without its behaviour. Its label
 * reads at the toolbar row's one type size, the size of the matter's name in
 * the top bar, not at the tab primitive's larger phone size.
 */
export const WorkspaceViewTabFace = ({
  actionSpace,
  ...props
}: WorkspaceViewTabFaceProps) => (
  <TabsTab
    {...props}
    className={cn(
      "h-full sm:h-full",
      TOOLBAR_ROW_TEXT,
      WORKSPACE_VIEW_TAB_ACTION_SPACE_CLASS[actionSpace],
    )}
  />
);

/** A view's name on its tab: the width at which it is cut short. */
export const WORKSPACE_VIEW_TAB_NAME_CLASS = "max-w-36 whitespace-pre";

/** A view's name on its tab before the switcher mounts: the same box, cut
 *  short the same way, with no hint that shows the whole name. */
export const WorkspaceViewTabNameFace = ({ name }: { name: string }) => (
  <BidiText
    as="span"
    className={cn(TRUNCATED_TEXT_LINES_CLASS[1], WORKSPACE_VIEW_TAB_NAME_CLASS)}
    data-slot="truncated-text"
  >
    {name}
  </BidiText>
);

export type WorkspaceViewSwitcherFaceProps<
  View extends WorkspaceViewSwitcherItem,
> = {
  activeViewId: string;
  ariaLabel: string;
  /** The strip's reading direction; the document's when left out. */
  direction?: InlineDirection | undefined;
  views: readonly View[];
  renderIcon: (view: View) => ReactNode;
  /**
   * A view's name in its tab's name box, for a name the caller draws itself
   * (one that waits on the app's messages); `null`, or no callback, draws
   * the view's own name.
   */
  renderName?: ((view: View) => ReactNode) | undefined;
  /** Which tabs the loaded switcher gives an action menu. */
  actionMenus: "active" | "every" | "none";
  addControl?: ReactNode;
};

/**
 * The strip as it looks before its behaviour has loaded: the same tabs, names
 * and icons, with no reordering, menus or renaming.
 */
export const WorkspaceViewSwitcherFace = <
  View extends WorkspaceViewSwitcherItem,
>({
  activeViewId,
  ariaLabel,
  direction,
  views,
  renderIcon,
  renderName,
  actionMenus,
  addControl,
}: WorkspaceViewSwitcherFaceProps<View>) => (
  <WorkspaceViewStrip
    activeViewId={activeViewId}
    addControl={addControl}
    ariaLabel={ariaLabel}
    direction={direction}
  >
    {views.map((view) => {
      const name = renderName?.(view) ?? null;
      return (
        <div className="relative flex h-full items-center" key={view.id}>
          <WorkspaceViewTabFace
            actionSpace={workspaceViewTabActionSpace(
              actionMenus === "every" ||
                (actionMenus === "active" && view.id === activeViewId),
              actionMenus !== "none",
            )}
            value={view.id}
          >
            {renderIcon(view)}
            {name === null ? (
              <WorkspaceViewTabNameFace name={view.name} />
            ) : (
              <span
                className={cn(
                  TRUNCATED_TEXT_LINES_CLASS[1],
                  WORKSPACE_VIEW_TAB_NAME_CLASS,
                )}
                data-slot="truncated-text"
              >
                {name}
              </span>
            )}
          </WorkspaceViewTabFace>
        </div>
      );
    })}
  </WorkspaceViewStrip>
);
