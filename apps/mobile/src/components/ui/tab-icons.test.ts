import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { BAR_GLYPHS } from "../../bar-glyphs.gen";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");
const read = (file: string) =>
  readFileSync(path.join(REPO_ROOT, file), "utf-8");

// The phone and the web each name the glyph they draw, in apps that cannot
// import each other. What the web's shared icons draw is checked in
// packages/ui: `CaseLawIcon` in icons.test.ts, `MattersNavIcon` in
// matter-icon.test.tsx.
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- one app cannot import another, and the list is part of the web app
const WEB_NAV = read("apps/web/src/components/workspace-primary-nav.ts");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- one app cannot import another, and the menu is part of the web app
const WEB_USER_MENU = read("apps/web/src/components/sidebar-user-menu.tsx");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the system draws the tab bar from these names, so a test sees no glyph without a device
const APP_TABS = read("apps/mobile/src/app/(tabs)/_layout.tsx");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the rows are private to the screen, and the screen draws only on a device
const APP_MORE = read("apps/mobile/src/app/(tabs)/more.tsx");

/** `icon: XIcon, id: "x"` pairs of the web's primary navigation. */
const webNavIcons = (): Map<string, string> =>
  new Map(
    [...WEB_NAV.matchAll(/icon: (\w+),\s*id: "(\w+)"/gu)].map(
      ([, icon, id]) => [id ?? "", icon ?? ""],
    ),
  );

/** lucide's glyph name for a component (`MessageSquareIcon` is `message-square`). */
const glyphOf = (component: string) =>
  component
    .replace(/Icon$/u, "")
    .replaceAll(/(?<=[a-z\d])(?=[A-Z])/gu, "-")
    .toLowerCase();

/**
 * The glyph each tab draws, by route: the lucide name `tabIcon` reads the
 * asset catalog's image by on iOS and lucide's font draws elsewhere
 * (`tabIcon("list-todo")`).
 */
const tabGlyphs = (): Map<string, string> => {
  const layout = APP_TABS;
  return new Map(
    [
      ...layout.matchAll(
        // Props sort alphabetically, so `name` need not come first.
        /Trigger\b[^>]*?\bname="(\w+)"[^>]*>[\s\S]*?tabIcon\("([\w-]+)"\)/gu,
      ),
    ].map(([, route, glyph]) => [route ?? "", glyph ?? ""]),
  );
};

test("every tab draws a lucide glyph the asset catalog carries", () => {
  const glyphs = tabGlyphs();
  expect([...glyphs.keys()].toSorted()).toEqual(
    ["index", "matters", "more", "tasks"].toSorted(),
  );
  for (const glyph of glyphs.values()) {
    expect(Object.keys(BAR_GLYPHS)).toContain(glyph);
  }
});

test("the chat tab draws the web navigation's chat glyph", () => {
  expect(tabGlyphs().get("index")).toBe(
    glyphOf(webNavIcons().get("chat") ?? ""),
  );
});

test("More's case-law row draws the web navigation's case-law glyph", () => {
  expect(webNavIcons().get("caseLaw")).toBe("CaseLawIcon");
  expect(APP_MORE).toMatch(
    new RegExp(`glyph: "${glyphOf("BookOpenIcon")}",\\s*href: "/law"`, "u"),
  );
});

test("the matters tab draws the web's matter glyph, lucide's layers", () => {
  expect(webNavIcons().get("matters")).toBe("MattersNavIcon");
  expect(tabGlyphs().get("matters")).toBe("layers");
});

test("More's settings row draws the web user menu's settings glyph", () => {
  expect(WEB_USER_MENU).toContain("<CogIcon />");
  expect(APP_MORE).toMatch(
    new RegExp(`glyph: "${glyphOf("CogIcon")}",\\s*href: "/settings"`, "u"),
  );
});
