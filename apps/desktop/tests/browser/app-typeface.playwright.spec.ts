import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { readdirSync } from "node:fs";

import { catalogOf, messageIn } from "../catalog-messages";
import {
  delayTypefaces,
  lettersWithoutAppFace,
  textFrames,
  TYPEFACE_FAULTS,
  watchTextFrames,
  withholdTypefaces,
} from "./app-typeface";
import { enforceDesktopCsp } from "./desktop-csp";
import {
  ONBOARDING_SCREENS,
  openOnboardingWindow,
} from "./desktop-window-harness";
import { expectAskedAfterLoad, keepRequestTimes } from "./page-load-timing";
import { emitTauriEvent, installTauriIpc, tauriInvocations } from "./tauri-ipc";
import { TYPEFACE_ADDRESS } from "./typefaces-at-hand";

const FIRST_SCREEN =
  ONBOARDING_SCREENS.at(0)?.snapshot ?? panic("Setup has no first screen.");

/** The words Rust hands a small dialog. */
const dialogStrings = (language: string) =>
  Object.fromEntries(
    [...catalogOf(language)].flatMap(([name, text]) =>
      name.startsWith("dialog.") ? [[name.slice("dialog.".length), text]] : [],
    ),
  );

/** What Rust puts in the address of a small dialog. */
const dialogHash = (language: string) =>
  new URLSearchParams({
    lang: language,
    strings: JSON.stringify(dialogStrings(language)),
  }).toString();

/** Opens the dialog that asks whether to take a document over. */
const openTakeoverDialog = async (page: Page, language: string) => {
  await installTauriIpc(page, {
    windowLabel: "takeover-dialog",
    unhandled: "resolveUndefined",
    arg: null,
    handlers: () => ({ fit_static_dialog: () => null }),
  });
  await page.goto(`/takeover-dialog.html#${dialogHash(language)}`);
  await expect
    .poll(async () => (await textFrames(page)).firstText)
    .toContain(messageIn(language, "dialog.takeoverSubtitle"));
};

/** What the page told the native side went wrong. */
const reportedErrors = async (page: Page) =>
  (await tauriInvocations(page)).flatMap(({ args, command }) =>
    command === "desktop_report_error" ? [args["report"]] : [],
  );

const PAGES = readdirSync(
  new URL("../../src/mainview/", import.meta.url),
).filter((file) => file.endsWith(".html"));

/** One text for each file the typefaces are split into. */
const SAMPLES = {
  arabic: "الإعدادات",
  latin: "Settings",
  "latin-ext": "Žluťoučký kůň",
};

// Every window is one of these pages, so each has the faces for every
// language, under the policy the app ships.
for (const file of PAGES) {
  // The web view shows nothing of a page that is still loading.
  test(`${file} loads and draws while its typefaces are stalled`, async ({
    page,
  }) => {
    await withholdTypefaces(page, "stalled");
    await watchTextFrames(page);
    await installTauriIpc(page, {
      windowLabel: "typeface",
      unhandled: "resolveUndefined",
      arg: null,
      handlers: () => ({}),
    });
    await page.goto(`/${file}#${dialogHash("cs")}`);
    await expect
      .poll(async () => (await textFrames(page)).firstText)
      .not.toBe("");
  });

  test(`${file} draws its text in the typefaces the app ships`, async ({
    page,
  }) => {
    await enforceDesktopCsp(page);
    await installTauriIpc(page, {
      windowLabel: "typeface",
      unhandled: "resolveUndefined",
      arg: null,
      handlers: () => ({}),
    });
    await page.goto(`/${file}#${dialogHash("en")}`);
    await page.evaluate((samples) => {
      for (const [script, text] of Object.entries(samples)) {
        const line = document.createElement("p");
        line.dataset["sample"] = script;
        // The weight of the titles, the lightest the app writes in.
        line.style.fontWeight = "300";
        line.textContent = text;
        document.body.append(line);
      }
    }, SAMPLES);
    for (const script of Object.keys(SAMPLES)) {
      const sample = page.locator(`[data-sample=${script}]`);
      await expect(sample).toBeVisible();
      await expect(sample).toHaveCSS("font-family", /ui-sans-serif/u);
      await expect(sample).toHaveCSS("font-weight", "300");
    }
    await expect
      .poll(async () => await lettersWithoutAppFace(page))
      .toEqual([]);
  });
}

// A language of each file the typefaces are split into.
for (const language of ["en", "cs", "ar"] as const) {
  test(`setup's first frame is in its language and its typefaces (${language})`, async ({
    page,
  }) => {
    await delayTypefaces(page);
    await watchTextFrames(page);
    await openOnboardingWindow(page, FIRST_SCREEN, {
      language,
      platform: "windows",
      scheme: "light",
    });
    const { firstText, undrawn } = await textFrames(page);
    expect(firstText.split("\n")).toContain(
      await page.getByRole("heading", { level: 1 }).textContent(),
    );
    expect(undrawn).toEqual([]);
    // The computer's own language stays a reading, not a choice someone made.
    expect(
      (await tauriInvocations(page)).map(({ command }) => command),
    ).not.toContain("set_desktop_language");
  });

  test(`a small dialog's first frame is in its typefaces (${language})`, async ({
    page,
  }) => {
    await delayTypefaces(page);
    await watchTextFrames(page);
    await openTakeoverDialog(page, language);
    expect((await textFrames(page)).undrawn).toEqual([]);
    expect(await reportedErrors(page)).toEqual([]);
  });
}

test("a language chosen later is drawn in its typefaces from its first frame", async ({
  page,
}) => {
  await delayTypefaces(page);
  await watchTextFrames(page);
  await openOnboardingWindow(page, FIRST_SCREEN, {
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  await emitTauriEvent(page, "desktop-language-changed", { language: "cs" });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    messageIn("cs", "onboarding.connectTitle"),
  );
  expect((await textFrames(page)).undrawn).toEqual([]);
});

test("a window's typefaces are no part of loading its page", async ({
  page,
}) => {
  await keepRequestTimes(page);
  await openOnboardingWindow(page, FIRST_SCREEN, {
    language: "cs",
    platform: "mac",
    scheme: "light",
  });
  await expectAskedAfterLoad(page, ".woff2");
});

test("a window has its typefaces at hand while the dev server is busy", async ({
  page,
}) => {
  const asked = new Set<string>();
  page.on("request", (request) => {
    if (request.url().includes("/fonts/")) {
      asked.add(request.url());
    }
  });
  // Routes added later go first, so only what would reach the server waits.
  await page.context().route(TYPEFACE_ADDRESS, () => {});
  await watchTextFrames(page);
  await openOnboardingWindow(page, FIRST_SCREEN, {
    language: "cs",
    platform: "windows",
    scheme: "light",
  });
  expect(await lettersWithoutAppFace(page)).toEqual([]);
  expect(await reportedErrors(page)).toEqual([]);

  // The rules and the files, each from an address the server has too.
  expect(asked.size).toBeGreaterThan(1);
  for (const address of asked) {
    expect(address).toMatch(TYPEFACE_ADDRESS);
    const answer = await page.request.get(address);
    expect(answer.ok(), address).toBe(true);
    expect(answer.headers()["content-type"], address).toMatch(
      /^(?:text\/javascript|text\/css|font\/woff2)/u,
    );
  }
});

// The text matters more than its typeface: it shows, and the fault is told.
for (const fault of TYPEFACE_FAULTS) {
  test(`a small dialog shows its text when its typefaces are ${fault}`, async ({
    page,
  }) => {
    await withholdTypefaces(page, fault);
    await watchTextFrames(page);
    await openTakeoverDialog(page, "cs");
    expect((await textFrames(page)).undrawn).not.toEqual([]);
    await expect
      .poll(async () => await reportedErrors(page))
      .toEqual([
        expect.objectContaining({
          code: "typefaceUnavailable",
          window: "takeoverDialog",
        }),
      ]);
  });

  test(`setup shows its text when its typefaces are ${fault}`, async ({
    page,
  }) => {
    await withholdTypefaces(page, fault);
    await watchTextFrames(page);
    await openOnboardingWindow(page, FIRST_SCREEN, {
      language: "cs",
      platform: "windows",
      scheme: "light",
      typefaces: "withheld",
    });
    const { firstText, undrawn } = await textFrames(page);
    expect(firstText.split("\n")).toContain(
      await page.getByRole("heading", { level: 1 }).textContent(),
    );
    expect(undrawn).not.toEqual([]);
    await expect
      .poll(async () => await reportedErrors(page))
      .toEqual([
        expect.objectContaining({
          code: "typefaceUnavailable",
          window: "onboarding",
        }),
      ]);
  });
}
