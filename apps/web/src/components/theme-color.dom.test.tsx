import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { createTestPresentationPrefsSync } from "@/lib/account/presentation-prefs/sync.test-fixtures";

import { defaultPresentationPrefs } from "../lib/account/presentation-prefs/preferences";
import { createRootHead, THEME_COLOR } from "../routes/-root-head";

GlobalRegistrator.register({ url: "http://localhost:3000" });

// Happy DOM has no canvas renderer. Only that browser boundary is faked;
// the provider, computed body styles and metadata synchronizer remain real.
const canvasContextDescriptor =
  Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext") ??
  panic("Canvas context descriptor is missing");
const canvasReads = { refused: false };
Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
  configurable: true,
  value: (_kind: string, options?: CanvasRenderingContext2DSettings) => ({
    fillStyle: "",
    fillRect: () => undefined,
    getImageData() {
      // A browser may hand out a canvas that can only be painted on.
      if (canvasReads.refused || options?.willReadFrequently !== true) {
        throw new DOMException("The canvas is not readable", "SecurityError");
      }
      switch (this.fillStyle) {
        case "rgba(0, 0, 0, 0)":
          return { data: new Uint8ClampedArray([0, 0, 0, 0]) };
        case "rgb(255, 255, 255)":
          return { data: new Uint8ClampedArray([255, 255, 255, 255]) };
        case "rgb(22, 22, 22)":
          return { data: new Uint8ClampedArray([22, 22, 22, 255]) };
        default:
          return panic(`Unexpected theme fixture colour: ${this.fillStyle}`);
      }
    },
  }),
});

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { PresentationPrefsProvider } =
  await import("../lib/account/presentation-prefs/provider");
const { ThemeProvider, useTheme, THEMES } = await import("./theme-provider");

afterEach(() => {
  cleanup();
  document.head.replaceChildren();
  canvasReads.refused = false;
});

afterAll(async () => {
  Object.defineProperty(
    HTMLCanvasElement.prototype,
    "getContext",
    canvasContextDescriptor,
  );
  await unregisterDomEnvironment();
});

const ThemeControls = () => {
  const { setTheme } = useTheme();
  return (
    <>
      {THEMES.map((theme) => (
        <button type="button" key={theme} onClick={() => setTheme(theme)}>
          {theme}
        </button>
      ))}
    </>
  );
};

test("the page stands without a tint when the browser gives no page colour", async () => {
  canvasReads.refused = true;
  const headStyles = document.head.querySelectorAll("style").length;
  const view = render(
    <PresentationPrefsProvider
      initialPrefs={{ ...defaultPresentationPrefs, theme: "light" }}
      sync={createTestPresentationPrefsSync({
        ...defaultPresentationPrefs,
        theme: "light",
      })}
    >
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    </PresentationPrefsProvider>,
  );
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "dark" }));
  });
  expect(document.documentElement.classList.contains("dark")).toBe(true);
  expect(document.head.querySelector(`meta[name="${THEME_COLOR}"]`)).toBeNull();
  // The theme change finished: transitions are not left switched off.
  await act(
    async () =>
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          resolve();
        });
      }),
  );
  expect(document.head.querySelectorAll("style")).toHaveLength(headStyles);
});

test("a page whose body shows what lies under it sets no colour of its own", () => {
  const style = document.createElement("style");
  style.textContent = "body { background-color: rgba(0, 0, 0, 0); }";
  document.head.append(style);
  render(
    <PresentationPrefsProvider
      initialPrefs={{ ...defaultPresentationPrefs, theme: "light" }}
      sync={createTestPresentationPrefsSync(defaultPresentationPrefs)}
    >
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    </PresentationPrefsProvider>,
  );
  expect(document.head.querySelector(`meta[name="${THEME_COLOR}"]`)).toBeNull();
});

test("browser chrome follows the theme from first paint, light to dark and back, without duplicate metadata", async () => {
  const style = document.createElement("style");
  style.textContent = `
    body { background-color: rgb(255, 255, 255); }
    html.dark body { background-color: rgb(22, 22, 22); }
  `;
  document.head.append(style);
  const fallbackMetas = createRootHead(false).meta.flatMap((meta) =>
    "media" in meta ? [meta] : [],
  );
  for (const fallback of fallbackMetas) {
    const meta = document.createElement("meta");
    meta.name = fallback.name;
    meta.media = fallback.media;
    meta.content = fallback.content;
    document.head.append(meta);
  }
  // A window opened dark: prepaint-init.js paints the root before the
  // stylesheet arrives. The runtime switch to light must not inherit it.
  document.documentElement.style.backgroundColor = "#0c0c0d";
  const view = render(
    <PresentationPrefsProvider
      initialPrefs={{ ...defaultPresentationPrefs, theme: "light" }}
      sync={createTestPresentationPrefsSync({
        ...defaultPresentationPrefs,
        theme: "light",
      })}
    >
      <ThemeProvider>
        <ThemeControls />
      </ThemeProvider>
    </PresentationPrefsProvider>,
  );
  const themeMetaSelector = `meta[name="${THEME_COLOR}"]`;
  const activeMeta = document.head.querySelector(
    `${themeMetaSelector}:not([media])`,
  );
  expect(activeMeta?.getAttribute("content")).toBe("rgb(255 255 255)");
  expect(document.documentElement.style.backgroundColor).toBe("");

  for (const [theme, bodyColor, metaColor] of [
    ["dark", "rgb(22, 22, 22)", "rgb(22 22 22)"],
    ["light", "rgb(255, 255, 255)", "rgb(255 255 255)"],
  ] as const) {
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: theme }));
    });
    expect(getComputedStyle(document.body).backgroundColor).toBe(bodyColor);
    expect(activeMeta?.getAttribute("content")).toBe(metaColor);
    expect(document.head.querySelector(themeMetaSelector)).toBe(activeMeta);
    expect(document.head.querySelectorAll(themeMetaSelector)).toHaveLength(
      fallbackMetas.length + 1,
    );
  }
});
