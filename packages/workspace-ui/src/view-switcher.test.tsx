import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { BreadcrumbList } from "@stll/ui/breadcrumb";
import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/inspector";
import { TOOLBAR_ROW_TEXT } from "@stll/ui/layout-tokens";
import { MenuItem } from "@stll/ui/menu";

import { WorkspaceViewSwitcherFace } from "./view-strip";
import { WorkspaceViewSwitcher } from "./view-switcher";
import { WorkspaceViewTabName } from "./view-switcher-face";

const FONT_SIZE_CLASS = /^(?:[\w-]+:)*text-(?:xs|sm|base|lg|[2-9]?xl)$/u;

/** The font-size classes, breakpoint variants included, of each element of
 *  `markup` whose `data-slot` is `slot`. */
const fontSizeClassesBySlot = (markup: string, slot: string) =>
  [...markup.matchAll(new RegExp(`<[^>]*data-slot="${slot}"[^>]*>`, "gu"))]
    .map(([tag]) => /class="([^"]*)"/u.exec(tag)?.[1] ?? "")
    .map((classes) =>
      classes.split(" ").filter((name) => FONT_SIZE_CLASS.test(name)),
    );

/** Each tab's end-padding classes, keyed by the name of the view the tab
 *  draws, one entry per tab (a tab and its measuring copy are two). */
const endPaddingByViewName = (markup: string, names: readonly string[]) => {
  const tabs = [...markup.matchAll(/<[^>]*data-slot="tabs-tab"[^>]*>/gu)].map(
    (match) => ({
      classes: /class="([^"]*)"/u.exec(match[0])?.[1] ?? "",
      start: match.index,
    }),
  );
  const byName = new Map<string, string[][]>(names.map((name) => [name, []]));
  for (const [index, { classes, start }] of tabs.entries()) {
    const content = markup.slice(start, tabs[index + 1]?.start);
    const name = names.find((candidate) => content.includes(candidate));
    if (name === undefined) {
      throw new Error(`tab at ${start} names no view`);
    }
    byName
      .get(name)
      ?.push(classes.split(" ").filter((cls) => /(?:^|:)pe-/u.test(cls)));
  }
  return Object.fromEntries(byName);
};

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
    // The tab with the menu, and its measuring copy, keep its room at every
    // width; the other tab keeps it only from `sm` up, not on a phone.
    expect(
      endPaddingByViewName(
        markup,
        VIEWS.map((view) => view.name),
      ),
    ).toEqual({
      "All matters": [["pe-6.5"], ["pe-6.5"]],
      Deadlines: [["sm:pe-6.5"], ["sm:pe-6.5"]],
    });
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

  test("view tabs read at the breadcrumb's one type size at every width", () => {
    const switcher = renderToStaticMarkup(
      <WorkspaceViewSwitcher
        activeViewId="table"
        ariaLabel="Saved views"
        direction="ltr"
        overflowLabel="Show more"
        onViewChange={() => undefined}
        reorder={null}
        renderIcon={() => null}
        views={VIEWS}
      />,
    );
    const face = renderToStaticMarkup(
      <WorkspaceViewSwitcherFace
        actionMenus="active"
        activeViewId="table"
        ariaLabel="Saved views"
        renderIcon={() => null}
        views={VIEWS}
      />,
    );
    const breadcrumb = renderToStaticMarkup(<BreadcrumbList />);

    // The size itself is the requirement: the matter name's 14px.
    expect(TOOLBAR_ROW_TEXT).toBe("text-sm");
    expect(fontSizeClassesBySlot(breadcrumb, "breadcrumb-list")).toEqual([
      [TOOLBAR_ROW_TEXT],
    ]);
    // No breakpoint variant may set a tab apart from the breadcrumb: a
    // phone-only `text-base` once drew the tabs larger than the matter name.
    for (const markup of [switcher, face]) {
      const tabs = fontSizeClassesBySlot(markup, "tabs-tab");
      expect(tabs.length).toBeGreaterThan(0);
      for (const sizes of tabs) {
        expect(sizes.map((name) => name.replace(/^(?:[\w-]+:)+/u, ""))).toEqual(
          sizes.map(() => TOOLBAR_ROW_TEXT),
        );
        expect(sizes).toContain(TOOLBAR_ROW_TEXT);
      }
    }
  });

  test("a loading strip keeps a phone's menu room on the active tab only", () => {
    const markup = renderToStaticMarkup(
      <WorkspaceViewSwitcherFace
        actionMenus="active"
        activeViewId="table"
        ariaLabel="Saved views"
        renderIcon={() => null}
        views={VIEWS}
      />,
    );

    expect(
      endPaddingByViewName(
        markup,
        VIEWS.map((view) => view.name),
      ),
    ).toEqual({
      "All matters": [["pe-6.5"]],
      Deadlines: [["sm:pe-6.5"]],
    });
  });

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
