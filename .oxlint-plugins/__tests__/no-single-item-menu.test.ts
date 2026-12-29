import { describe, expect, test } from "bun:test";

import { runSingleRule } from "./lint-single-rule.ts";

const RULE = "no-single-item-menu";
const lint = async (source: string): Promise<number[]> =>
  (await runSingleRule(RULE, source, { sourcePath: "menu.tsx" })).lines;

/** One menu a line, so a reported line names its popup. */
const menus = (popups: readonly string[]): string =>
  popups
    .map(
      (popup) => `<Menu><MenuTrigger /><MenuPopup>${popup}</MenuPopup></Menu>;`,
    )
    .join("\n");

describe(RULE, () => {
  test.concurrent("rejects a popup that can offer only one item", async () => {
    const popups = [
      "<MenuItem>Remove</MenuItem>",
      "{canDelete && <MenuItem>Delete</MenuItem>}",
      "{canDelete ? <MenuItem>Delete</MenuItem> : null}",
      "{archived ? <MenuItem>Restore</MenuItem> : <MenuItem>Archive</MenuItem>}",
      "<MenuGroup><MenuGroupLabel>File</MenuGroupLabel><MenuItem /></MenuGroup>",
      "<><MenuSeparator /><MenuLinkItem /></>",
      "{/* the only one */}<MenuItem />",
    ];
    expect(await lint(menus(popups))).toEqual(
      popups.map((_, index) => index + 1),
    );
  });

  test.concurrent("rejects the aliased names and a submenu", async () => {
    const source = [
      "<DropdownMenu><DropdownMenuTrigger /><DropdownMenuContent><DropdownMenuItem /></DropdownMenuContent></DropdownMenu>;",
      "<MenuSub><MenuSubTrigger /><MenuSubPopup><MenuItem /></MenuSubPopup></MenuSub>;",
    ].join("\n");
    expect(await lint(source)).toEqual([1, 2]);
  });

  test.concurrent("accepts a popup that can offer a second item", async () => {
    expect(
      await lint(
        menus([
          "<MenuItem /><MenuItem />",
          "<MenuItem />{canDelete && <MenuItem />}",
          "{open ? <MenuItem /> : <><MenuItem /><MenuItem /></>}",
        ]),
      ),
    ).toEqual([]);
  });

  test.concurrent("accepts items the markup does not count", async () => {
    expect(
      await lint(
        menus([
          "{views.map((view) => <MenuItem key={view.id} />)}",
          "<MenuItem /><MatterMenuItems />",
          "<MenuItem />{renderItems()}",
          "<MenuItem />{extraItems}",
        ]),
      ),
    ).toEqual([]);
  });

  test.concurrent(
    "accepts a split button's menu and a menu with no trigger",
    async () => {
      const source = [
        "<SplitButton menu={<MenuPopup><MenuItem /></MenuPopup>}>Save</SplitButton>;",
        "<Menu open={open}><MenuAnchor /><MenuPopup><MenuItem /></MenuPopup></Menu>;",
      ].join("\n");
      expect(await lint(source)).toEqual([]);
    },
  );
});
