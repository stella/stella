import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import {
  CLIPBOARD_WINDOW_SESSION_EVENT,
  isClipboardSnapshot,
} from "../../src/clipboard/clipboard-types";
import type { ClipboardSnapshot } from "../../src/clipboard/clipboard-types";
import enMessages from "../../src/i18n/langs/en.json" with { type: "json" };
import { emitTauriEvent, installTauriIpc, tauriInvocations } from "./tauri-ipc";

const SNAPSHOT = {
  revision: 3,
  captureStatus: "active",
  groupLimit: 24,
  groups: [],
  items: [
    {
      copiedAt: "2026-09-08T05:00:00.000Z",
      groupId: null,
      groupedAt: null,
      id: "clip-1",
      name: null,
      plainText: "Clause 4 survives termination",
      sourceApp: null,
      type: "text",
    },
  ],
  persistence: { imageCleanup: "idle", status: "encrypted" },
  retention: "month",
  screenCapture: "hidden",
  sourceAppExclusionLimit: 128,
  sourceAppExclusions: [],
  sourceAppVisuals: [],
  welcomeStatus: "completed",
} satisfies ClipboardSnapshot;

const EMPTY_TEXT = enMessages.clipboard.emptyDescription;

type WindowLanguage = "ar" | "en";

/**
 * Opens the Clips window with the history read held until the spec answers
 * it, and records whether the empty-history text was ever on screen.
 */
const openWithHeldSnapshot = async (
  page: Page,
  language: WindowLanguage = "en",
) => {
  expect(isClipboardSnapshot(SNAPSHOT)).toBe(true);
  await page.addInitScript((emptyText) => {
    const seen = { empty: false };
    Object.assign(window, { __clipsEmptySeen: seen });
    new MutationObserver(() => {
      // The observer starts before the page has a body.
      if (document.documentElement.textContent.includes(emptyText)) {
        seen.empty = true;
      }
    }).observe(document, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  }, EMPTY_TEXT);
  // A window that was open before keeps the app's language for its next start.
  await page.addInitScript((stored) => {
    localStorage.setItem("stella-desktop-language", stored);
  }, language);
  await installTauriIpc(page, {
    windowLabel: "clipboard",
    unhandled: "resolveUndefined",
    arg: { snapshot: SNAPSHOT, language },
    handlers: ({ snapshot, language: appLanguage }) => {
      const held = Promise.withResolvers<unknown>();
      Object.assign(window, {
        __clipsSnapshot: {
          fail: () => held.reject(new TypeError("history read failed")),
          release: () => held.resolve(structuredClone(snapshot)),
        },
      });
      return {
        clipboard_get_snapshot: async () => await held.promise,
        get_desktop_appearance: () => "system",
        get_desktop_language: () => appLanguage,
        registry_get_state: () => ({ status: "disconnected" }),
      };
    },
  });
  await page.goto("/");
};

const answerSnapshot = async (page: Page, outcome: "fail" | "release") => {
  await page.evaluate((key) => {
    const control: unknown = Reflect.get(window, "__clipsSnapshot");
    const settle: unknown =
      typeof control === "object" && control !== null
        ? Reflect.get(control, key)
        : undefined;
    if (typeof settle !== "function") {
      throw new TypeError("The held history read is not installed");
    }
    Reflect.apply(settle, undefined, []);
  }, outcome);
};

const emptyTextWasShown = async (page: Page) =>
  await page.evaluate(() => {
    const seen: unknown = Reflect.get(window, "__clipsEmptySeen");
    if (typeof seen !== "object" || seen === null) {
      throw new TypeError("The empty-state observer is not installed");
    }
    const empty: unknown = Reflect.get(seen, "empty");
    return empty === true;
  });

test("Clips shows placeholder cards until its history arrives, never the empty state", async ({
  page,
}) => {
  await openWithHeldSnapshot(page);
  const loading = page.getByRole("status", {
    name: enMessages.clipboard.loadingClips,
  });
  await expect(loading).toBeVisible();
  await expect(page.getByText(EMPTY_TEXT)).toHaveCount(0);

  await answerSnapshot(page, "release");
  await expect(page.getByText("Clause 4 survives termination")).toBeVisible();
  await expect(loading).toHaveCount(0);
  expect(await emptyTextWasShown(page)).toBe(false);
});

test("Clips shows the read error, not endless placeholders, when its history cannot be read", async ({
  page,
}) => {
  await openWithHeldSnapshot(page);
  const loading = page.getByRole("status", {
    name: enMessages.clipboard.loadingClips,
  });
  await expect(loading).toBeVisible();

  await answerSnapshot(page, "fail");
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: enMessages.clipboard.errorReadHistory }),
  ).toBeVisible();
  await expect(loading).toHaveCount(0);
});

/** Holds the code of the Clips screen back, as a busy computer would. */
const holdScreenCode = async (page: Page) => {
  const held = Promise.withResolvers<"arrives" | "is lost">();
  await page.route("**/ClipboardApp.tsx*", async (route) => {
    if ((await held.promise) === "arrives") {
      await route.continue();
    } else {
      await route.abort();
    }
  });
  return {
    lose: () => held.resolve("is lost"),
    release: () => held.resolve("arrives"),
  };
};

/** Where the window's lasting parts stand, and how its search field is drawn.
 *  The mark leads the toolbar; the menu and the close button end it. */
const windowOutline = async (page: Page) =>
  await page.evaluate(() => {
    const place = (element: Element | null | undefined) => {
      if (!element) {
        throw new TypeError("A part of the Clips window is missing");
      }
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height].map((value) => Math.round(value * 10) / 10);
    };
    const search = document.querySelector(".clipboard-search");
    const glyphs = [...document.querySelectorAll(".clipboard-controls svg")];
    const style = search ? getComputedStyle(search) : null;
    return {
      toolbar: place(document.querySelector(".clipboard-controls")),
      search: place(search),
      searchLook: [
        style?.backgroundColor,
        style?.backgroundClip,
        style?.border,
        style?.borderRadius,
        style?.boxShadow,
      ],
      glyphOpacity: [0, -2, -1].map((index) => {
        const glyph = glyphs.at(index);
        return glyph ? getComputedStyle(glyph).opacity : null;
      }),
      mark: place(glyphs.at(0)),
      menu: place(glyphs.at(-2)),
      close: place(glyphs.at(-1)),
    };
  });

const cards = async (page: Page, selector: string) =>
  await page.locator(selector).evaluateAll((elements) =>
    elements.map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const { borderRadius } = getComputedStyle(element);
      return { borderRadius, height, width, x, y };
    }),
  );

const OUTLINE_CARD = "[data-clipboard-outline] [data-slot='skeleton']";
const LOADING_CARD = "[data-clipboard-loading] [data-slot='skeleton']";

for (const { language, width } of [
  { language: "en", width: 1100 },
  { language: "ar", width: 1100 },
  // An ultrawide screen, and the narrowest one the window opens on.
  { language: "en", width: 5084 },
  { language: "ar", width: 988 },
] as const) {
  test(`Clips shows its outline at once, and nothing moves as the ${language} window of ${width} pixels fills in`, async ({
    page,
  }) => {
    await page.setViewportSize({ height: 326, width });
    const code = await holdScreenCode(page);
    await openWithHeldSnapshot(page, language);

    await expect(page.locator(OUTLINE_CARD).first()).toBeVisible();
    const outline = await windowOutline(page);
    const outlineCards = await cards(page, OUTLINE_CARD);
    // The cards reach past the far edge, from the side reading starts on.
    const first = outlineCards.at(0);
    const last = outlineCards.at(-1);
    if (!first || !last) {
      throw new TypeError("The outline draws no cards");
    }
    expect(language === "ar" ? first.x + first.width : first.x).toBe(
      language === "ar" ? width - 20 : 20,
    );
    expect(language === "ar" ? -last.x : last.x + last.width).toBeGreaterThan(
      language === "ar" ? 0 : width,
    );

    code.release();
    await expect(page.locator(LOADING_CARD).first()).toBeVisible();
    expect(await windowOutline(page)).toEqual(outline);
    expect(await cards(page, LOADING_CARD)).toEqual(outlineCards);

    await answerSnapshot(page, "release");
    await expect(page.getByText("Clause 4 survives termination")).toBeVisible();
    expect(await windowOutline(page)).toEqual(outline);
    expect(await cards(page, "[data-clipboard-id]")).toEqual([first]);
  });
}

// The native side shows the window once its page has loaded.
test("the code of Clips is no part of loading its page", async ({ page }) => {
  // The page of the test server is hundreds of files, more than are kept.
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(10_000);
  });
  await openWithHeldSnapshot(page);
  await expect(page.locator(LOADING_CARD).first()).toBeVisible();
  const { asked, loaded } = await page.evaluate(() => ({
    asked: performance
      .getEntriesByType("resource")
      .filter(({ name }) =>
        new URL(name).pathname.endsWith("/ClipboardApp.tsx"),
      )
      .map(({ startTime }) => startTime),
    loaded: performance
      .getEntriesByType("navigation")
      .map((entry) =>
        entry instanceof PerformanceNavigationTiming ? entry.loadEventEnd : 0,
      ),
  }));
  expect(loaded).toEqual([expect.any(Number)]);
  expect(Math.max(...loaded)).toBeGreaterThan(0);
  expect(asked).not.toEqual([]);
  expect(Math.min(...asked)).toBeGreaterThanOrEqual(Math.max(...loaded));
});

test("Clips takes its outline away when its code cannot be loaded", async ({
  page,
}) => {
  const code = await holdScreenCode(page);
  await openWithHeldSnapshot(page);
  await expect(page.locator(OUTLINE_CARD).first()).toBeVisible();
  code.lose();
  await expect(page.locator("[data-clipboard-outline]")).toHaveCount(0);
});

test("the Clips outline stands still for people who asked for less motion", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await holdScreenCode(page);
  await openWithHeldSnapshot(page);
  const card = page.locator(OUTLINE_CARD).first();
  await expect(card).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(card).not.toHaveCSS("animation-name", "none");
});

const paintReports = async (page: Page) =>
  (await tauriInvocations(page)).filter(
    ({ command }) => command === "clipboard_report_painted",
  ).length;

test("Clips reports its paint once its history is on screen, and again for each open", async ({
  page,
}) => {
  await openWithHeldSnapshot(page);
  await expect(page.locator(LOADING_CARD).first()).toBeVisible();
  const afterTwoFrames = async () =>
    await page.evaluate(
      async () =>
        await new Promise<undefined>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => resolve(undefined));
            });
          });
        }),
    );

  await expect
    .poll(async () =>
      (await tauriInvocations(page)).some(
        ({ args, command }) =>
          command === "plugin:event|listen" &&
          args["event"] === CLIPBOARD_WINDOW_SESSION_EVENT,
      ),
    )
    .toBe(true);

  // Placeholders are not the clips somebody waits for.
  await emitTauriEvent(page, CLIPBOARD_WINDOW_SESSION_EVENT, {
    type: "opened",
  });
  await afterTwoFrames();
  expect(await paintReports(page)).toBe(0);

  await answerSnapshot(page, "release");
  await expect.poll(async () => await paintReports(page)).toBe(1);

  await emitTauriEvent(page, CLIPBOARD_WINDOW_SESSION_EVENT, {
    reason: "requested",
    type: "hidden",
  });
  await emitTauriEvent(page, CLIPBOARD_WINDOW_SESSION_EVENT, {
    type: "opened",
  });
  await expect.poll(async () => await paintReports(page)).toBe(2);
});

test("a Clips window hidden before its paint does not report it at the next open", async ({
  page,
}) => {
  await openWithHeldSnapshot(page);
  await answerSnapshot(page, "release");
  await expect.poll(async () => await paintReports(page)).toBe(1);

  // A hidden window may draw no frames until it is shown again.
  await page.evaluate(() => {
    const frames: FrameRequestCallback[] = [];
    const nativeRequest = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => frames.push(callback);
    window.addEventListener("test:draw-frames", () => {
      window.requestAnimationFrame = nativeRequest;
      for (const callback of frames.splice(0)) {
        nativeRequest(callback);
      }
    });
  });
  await emitTauriEvent(page, CLIPBOARD_WINDOW_SESSION_EVENT, {
    type: "opened",
  });
  await emitTauriEvent(page, CLIPBOARD_WINDOW_SESSION_EVENT, {
    reason: "requested",
    type: "hidden",
  });
  await page.evaluate(async () => {
    window.dispatchEvent(new Event("test:draw-frames"));
    await new Promise<undefined>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve(undefined));
        });
      });
    });
  });
  expect(await paintReports(page)).toBe(1);

  await emitTauriEvent(page, CLIPBOARD_WINDOW_SESSION_EVENT, {
    type: "opened",
  });
  await expect.poll(async () => await paintReports(page)).toBe(2);
});
