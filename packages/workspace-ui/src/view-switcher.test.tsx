import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/inspector";
import { MenuItem } from "@stll/ui/menu";

import { WorkspaceViewSwitcher } from "./view-switcher";
import { WorkspaceViewTabName } from "./view-switcher-face";

const VIEWS = [
  { id: "table", name: "All matters", kind: "table" },
  { id: "calendar", name: "Deadlines", kind: "calendar" },
] as const;

describe("WorkspaceViewSwitcher", () => {
  test("renders an unnamed view's display label in muted text", () => {
    const markup = renderToStaticMarkup(
      <WorkspaceViewTabName name="" namePlaceholder="Tabulka" />,
    );
    expect(markup).toContain("Tabulka");
    expect(markup).toContain("text-muted-foreground");
  });

  test("renders generic view identity and host presentation slots", () => {
    const markup = renderToStaticMarkup(
      <WorkspaceViewSwitcher
        activeViewId="table"
        addControl={<button type="button">Add view</button>}
        ariaLabel="Saved views"
        direction="ltr"
        overflowLabel="Show more"
        onViewChange={() => undefined}
        reorder={null}
        actionMenu={{
          label: "Actions",
          renderItems: (view) =>
            view.id === "table" ? <MenuItem>Rename</MenuItem> : null,
        }}
        renderIcon={(view) => <span>{view.kind}</span>}
        views={VIEWS}
      />,
    );

    expect(markup).toContain("Saved views");
    expect(markup).toContain('data-slot="workspace-view-switcher"');
    expect(markup).toContain('dir="ltr"');
    expect(markup).toContain("All matters");
    expect(markup).toContain("Deadlines");
    expect(markup).toContain("Add view");
    expect(markup).toContain('aria-label="Actions"');
    expect(markup).toContain("lucide-ellipsis-vertical");
    expect(markup).toContain('draggable="false"');
    // One toolbar row, the same height as the frame's top bar and a kanban
    // column header, so the three rows line up in any host.
    expect(markup).toContain(
      `class="flex min-w-0 flex-1 items-center gap-1 px-2 ${TOOLBAR_ROW_HEIGHT}"`,
    );
    expect(markup).toContain(
      'class="relative flex h-full min-w-0 flex-1 items-center gap-0.5"',
    );
    expect(markup).toContain("h-full min-w-0 gap-0");
    expect(markup).toContain('data-slot="tabs-list"');
    // Each tab and its measuring copy reserve the action menu's room.
    expect(markup.match(/pe-6\.5/gu)).toHaveLength(VIEWS.length * 2);
    expect(markup).toContain('class="relative flex h-full items-center"');
    // The tab actions and the add action sit on the row's centre line, with
    // the toolbar controls beside the strip: nothing is nudged off it
    // (orientation-gate.playwright.spec.ts in @stll/ui measures the row).
    expect(markup).toContain(
      'class="absolute inset-e-0 top-1/2 -translate-y-1/2"',
    );
    expect(markup).not.toMatch(/[\s"](?:translate-y-1|mt-1|pt-2)[\s"]/u);
    // The add button immediately follows the tabs in the measured row.
    expect(markup).toContain(
      '</div></div><div class="flex shrink-0 items-center"><button type="button">Add view</button>',
    );
    expect(markup).not.toContain("border-s");
    // Before the row is measured every view is a tab, and nothing overflows.
    expect(markup).not.toContain("workspace-view-overflow-trigger");
  });

  test.each([null, undefined, false, true])(
    "does not reserve menu space when every action is %s",
    (actions) => {
      const markup = renderToStaticMarkup(
        <WorkspaceViewSwitcher
          activeViewId="table"
          ariaLabel="Saved views"
          direction="ltr"
          overflowLabel="Show more"
          onViewChange={() => undefined}
          reorder={null}
          actionMenu={{ label: "Actions", renderItems: () => actions }}
          renderIcon={() => null}
          views={VIEWS}
        />,
      );

      expect(markup).toContain("All matters");
      expect(markup).not.toContain("pe-6.5");
    },
  );

  test("applies the drop direction to the rendered switcher", () => {
    const markup = renderToStaticMarkup(
      <WorkspaceViewSwitcher
        activeViewId="table"
        ariaLabel="Saved views"
        direction="rtl"
        overflowLabel="Show more"
        onViewChange={() => undefined}
        reorder={null}
        renderIcon={() => null}
        views={VIEWS}
      />,
    );

    expect(markup).toContain('dir="rtl"');
  });

  test("renders the editing branch without the normal label or actions", () => {
    const markup = renderToStaticMarkup(
      <WorkspaceViewSwitcher
        activeViewId="table"
        ariaLabel="Saved views"
        direction="ltr"
        overflowLabel="Show more"
        editing={{
          viewId: "table",
          renderLabel: () => <input aria-label="Rename view" dir="ltr" />,
        }}
        onViewChange={() => undefined}
        reorder={null}
        actionMenu={{
          label: "Actions",
          renderItems: () => <MenuItem>Rename</MenuItem>,
        }}
        renderIcon={() => null}
        views={VIEWS.slice(0, 1)}
      />,
    );

    expect(markup).toContain("Rename view");
    expect(markup).not.toContain("Actions");
    expect(markup).toContain("pe-6.5");
  });
});
