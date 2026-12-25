import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { BAR_GLYPHS } from "../../bar-glyphs.gen";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");
const read = (file: string) =>
  readFileSync(path.join(REPO_ROOT, file), "utf-8");

// The phone and the web each name the glyph they draw, in apps that cannot
// import each other.
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the app cannot import the web app's icons
const WEB_NAV = read("apps/web/src/components/workspace-primary-nav.ts");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the app cannot import the web app's icons
const WEB_USER_MENU = read("apps/web/src/components/sidebar-user-menu.tsx");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the app cannot import the web app's icons
const UI_ICONS = read("packages/ui/src/icons.ts");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the app cannot import the web app's icons
const UI_MATTER_ICON = read("packages/ui/src/components/matter-icon.tsx");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the app cannot import the web app's icons
const APP_TABS = read("apps/mobile/src/app/(tabs)/_layout.tsx");
// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the app cannot import the web app's icons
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
  expect(UI_ICONS).toContain("export { BookOpenIcon as CaseLawIcon }");
  expect(APP_MORE).toMatch(
    new RegExp(`glyph: "${glyphOf("BookOpenIcon")}",\\s*href: "/law"`, "u"),
  );
});

test("the matters tab draws the web's matter glyph, lucide's layers", () => {
  expect(webNavIcons().get("matters")).toBe("MattersNavIcon");
  expect(UI_MATTER_ICON).toContain('import { LayersIcon } from "../icons";');
  expect(tabGlyphs().get("matters")).toBe("layers");
});

test("More's settings row draws the web user menu's settings glyph", () => {
  expect(WEB_USER_MENU).toContain("<CogIcon />");
  expect(APP_MORE).toMatch(
    new RegExp(`glyph: "${glyphOf("CogIcon")}",\\s*href: "/settings"`, "u"),
  );
});
