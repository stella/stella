import { chromium, expect, test } from "@playwright/test";
import type { Browser, Locator, Page } from "@playwright/test";
import { panic } from "better-result";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { BRAND_CLAIM } from "@stll/brand/claim";

import de from "../../src/i18n/langs/de.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { lettersWithoutAppFace } from "../browser/app-typeface";
import {
  ACCOUNT_NAME,
  ACCOUNT_ORIGIN,
  ORGANIZATION_NAME,
  startAccountServer,
} from "./account-server";
import { environment, openWindowsDesktop } from "./windows-desktop";
import type { AppWindow, Box, NativeElement } from "./windows-desktop";

// The installed app on a real Windows desktop, from its first launch to the
// end of setup, the way a person goes through it: with the mouse, on what is
// on the screen. Every step is kept as two pictures: the window as Windows
// draws it, and the whole screen.

const APP_ID = "legal.stella.desktop";
const WINDOW_TITLE = "stella desktop";
const LAUNCH_TIMEOUT_MS = 60_000;
/** Longer than the app takes to refresh what its menu says. */
const MENU_WATCH_MS = 25_000;
/** A menu is on screen well within this. */
const MENU_OPENS_MS = 3000;
const CLIPBOARD_WINDOW_TITLE = "stella clipboard";
const STATUS_ICON_NAME = "stella desktop";
/** The clipboard window is left out of screen pictures unless the user says
 *  otherwise; here the pictures must hold all a person sees. */
const PICTURES_SHOW_CLIPBOARD = "clipboard-screen-capture-visible-v1";
const TASKBAR_CLASS = "Shell_TrayWnd";
const HIDDEN_ICONS_CLASS = "TopLevelWindowForOverflowXamlIsland";
const SHOW_HIDDEN_ICONS = /hidden icons/iu;
const TASKBAR_CLOCK = /^Clock /u;
/** The marks Windows puts between the parts of a date it reads out. */
const DIRECTION_MARKS = /[\u200E\u200F]/gu;

const KEY = { control: 0x11, escape: 0x1b, shift: 0x10, v: 0x56 } as const;

const MESSAGES = { de, en };

const pictures = (...names: readonly string[]) =>
  path.join(environment("STELLA_CHECK_PICTURES"), ...names);
const appData = (...names: readonly string[]) =>
  path.join(environment("APPDATA"), APP_ID, ...names);
const webData = (...names: readonly string[]) =>
  path.join(environment("LOCALAPPDATA"), APP_ID, ...names);
const installed = (...names: readonly string[]) =>
  path.join(environment("LOCALAPPDATA"), WINDOW_TITLE, ...names);
const TYPEFACES = path.resolve(
  import.meta.dirname,
  "../../../../packages/brand/src/fonts",
);

const desktop = openWindowsDesktop();
let accountServer: Awaited<ReturnType<typeof startAccountServer>> | null = null;

test.beforeAll(async () => {
  mkdirSync(pictures(), { recursive: true });
  accountServer = await startAccountServer(
    await desktop.ask("accountServer", { origin: ACCOUNT_ORIGIN }),
  );
});
test.afterEach(async () => {
  const { expectedStatus, status, title } = test.info();
  const walked = title.replaceAll(/[^\w]+/gu, "-");
  for (const logs of [appData("logs"), webData("logs")]) {
    if (existsSync(logs)) {
      cpSync(logs, pictures("logs", walked), { recursive: true });
    }
  }
  if (status !== expectedStatus) {
    const name = `failed-${walked}`;
    await desktop.ask("pictureScreen", {
      path: pictures(`${name}.png`),
    });
    writeFileSync(
      pictures(`${name}.json`),
      JSON.stringify(await desktop.ask("allWindows"), null, 2),
    );
  }
});
test.afterAll(async () => {
  await desktop.ask("stop");
  desktop.close();
  appendFileSync(
    pictures("account-server.txt"),
    `${accountServer?.asked.join("\n") ?? ""}\n`,
  );
  await accountServer?.close();
});

type Look = { language: keyof typeof MESSAGES; mode: "dark" | "light" };

const startApp = async () => {
  await desktop.ask("start");
  // The port `install.ps1` is given in the workflow.
  const port = environment("STELLA_CHECK_DEBUGGING_PORT");
  const address = `http://127.0.0.1:${port}`;
  await expect
    .poll(
      async () => {
        const answer = await fetch(`${address}/json/version`, {
          signal: AbortSignal.timeout(2000),
          // swallow-ok: nothing listens until the app is up; the poll reports it
        }).catch(() => null);
        return answer?.ok ?? false;
      },
      { message: "the app's web view is up", timeout: LAUNCH_TIMEOUT_MS },
    )
    .toBe(true);
  // The page keeps the colour mode, motion and fonts it has on this computer.
  return await chromium.connectOverCDP(address, { noDefaults: true });
};

/** A computer the app never ran on, in the look the walk is for. */
const freshStart = async ({ language, mode }: Look) => {
  await desktop.ask("stop");
  await desktop.ask("closeBrowser");
  await desktop.ask("forgetAccount");
  // Windows lets go of a stopped program's files a moment after it ends.
  await expect(() => {
    for (const folder of [appData(), webData()]) {
      rmSync(folder, { force: true, recursive: true });
    }
  }).toPass({ timeout: LAUNCH_TIMEOUT_MS });
  await desktop.ask("colorMode", { mode });
  await desktop.ask("clear");
  mkdirSync(appData(), { recursive: true });
  // The app's own language choice; the computer itself is in English.
  writeFileSync(appData("language"), language);
  writeFileSync(appData(PICTURES_SHOW_CLIPBOARD), "");
  return await startApp();
};

/** The app's page that has `selector`, once it opens. */
const pageWith = async (browser: Browser, selector: string) => {
  const find = async () => {
    for (const page of browser
      .contexts()
      .flatMap((context) => context.pages())) {
      if ((await page.locator(selector).count()) === 1) {
        return page;
      }
    }
    return null;
  };
  await expect
    .poll(async () => (await find()) !== null, {
      message: `the window with ${selector} opens`,
      timeout: LAUNCH_TIMEOUT_MS,
    })
    .toBe(true);
  return (await find()) ?? panic(`The window with ${selector} closed.`);
};

/** The step's entrance and its picture have come to rest; an animation
 *  that repeats for as long as the step is open does not count. */
const settled = async (page: Page) => {
  await expect
    .poll(
      async () =>
        await page.evaluate(
          () =>
            document
              .getAnimations()
              .filter(
                ({ effect, playState }) =>
                  playState === "running" &&
                  Number.isFinite(effect?.getComputedTiming().endTime),
              ).length,
        ),
      { message: "the step comes to rest" },
    )
    .toBe(0);
};

/** The fonts Windows draws the page's title with, as the web view names them. */
const titleFonts = async (page: Page) => {
  const session = await page.context().newCDPSession(page);
  await session.send("DOM.enable");
  await session.send("CSS.enable");
  const { root } = await session.send("DOM.getDocument");
  const { nodeId } = await session.send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector: "h1",
  });
  const { fonts } = await session.send("CSS.getPlatformFontsForNode", {
    nodeId,
  });
  await session.detach();
  return fonts.map(({ familyName, isCustomFont }) => ({
    familyName,
    isCustomFont,
  }));
};

/** Holds the opening where it is, if it is still on view. It passes by itself,
 *  so a slow computer may be past it before the test sees the window. */
const holdOpening = async (page: Page) =>
  await page.evaluate(() => {
    const pane = document.querySelector("[data-opening=shown]");
    // The pane's own animation is the opening's length. Without it the opening
    // is over, and only waits for the app to answer.
    if (pane === null || pane.getAnimations().length === 0) {
      return null;
    }
    for (const animation of pane.getAnimations({ subtree: true })) {
      animation.pause();
      // Everything has arrived, and it does not leave yet.
      const { endTime } = animation.effect?.getComputedTiming() ?? {};
      if (typeof endTime === "number" && Number.isFinite(endTime)) {
        animation.currentTime = endTime - 1;
      }
    }
    return pane.querySelector("h1")?.textContent ?? null;
  });

const releaseOpening = async (page: Page) => {
  await page.evaluate(() => {
    const pane = document.querySelector("[data-opening=shown]");
    for (const animation of pane?.getAnimations({ subtree: true }) ?? []) {
      animation.play();
    }
  });
};

const appWindow = async (title: string): Promise<AppWindow | null> => {
  const { windows } = await desktop.ask("windows");
  return windows.find((candidate) => candidate.title === title) ?? null;
};

/** A person sees the window, with nothing over it. */
const seen = async (title: string) => {
  await expect
    .poll(async () => (await appWindow(title))?.shown, {
      message: `the window "${title}" is in plain sight`,
    })
    .toBe(true);
};

/** Keys go to the window a person sees, never to one out of sight. */
const inFront = async (title: string) => {
  await expect
    .poll(
      async () => {
        const { front } = await desktop.ask("windows");
        return { title: front.title, visible: front.visible };
      },
      { message: `the window "${title}" gets the keys` },
    )
    .toEqual({ title, visible: true });
};

/** Clicks where the control is on the screen, with the mouse. */
const click = async (title: string, control: Locator) => {
  await expect(control).toBeEnabled();
  await seen(title);
  const box =
    (await control.boundingBox()) ?? panic("The control is not on the page.");
  const { client } =
    (await appWindow(title)) ?? panic(`The window "${title}" closed.`);
  const ratio = await control.evaluate(() => window.devicePixelRatio);
  await desktop.ask("click", {
    x: Math.round(client.left + (box.x + box.width / 2) * ratio),
    y: Math.round(client.top + (box.y + box.height / 2) * ratio),
  });
};

const middle = ({ height, left, top, width }: Box) => ({
  x: left + Math.round(width / 2),
  y: top + Math.round(height / 2),
});

type WalkArgs = { look: Look; name: string };

/** One walk through setup, with its pictures and its record of what was in
 *  front when. */
const startWalk = async ({ look, name }: WalkArgs) => {
  const folder = pictures(name);
  mkdirSync(folder, { recursive: true });
  const record: unknown[] = [];
  const keep = (file: string, value: unknown) => {
    writeFileSync(path.join(folder, file), JSON.stringify(value, null, 2));
  };
  const note = async (label: string) => {
    const { at, front, windows } = await desktop.ask("windows");
    record.push({
      at,
      front,
      label,
      windows: windows.map(({ foreground, shown, title }) => ({
        foreground,
        shown,
        title,
      })),
    });
    keep("windows.json", record);
  };
  let taken = 0;
  const picture = async (label: string) => {
    taken += 1;
    const file = `${String(taken).padStart(2, "0")}-${label}`;
    await note(file);
    await desktop.ask("pictureScreen", {
      path: path.join(folder, `${file}-screen.png`),
    });
    const open = await appWindow(WINDOW_TITLE);
    if (open !== null) {
      await desktop.ask("picture", {
        height: open.height,
        left: open.left,
        path: path.join(folder, `${file}-window.png`),
        top: open.top,
        width: open.width,
      });
    }
  };

  const browser = await freshStart(look);
  const page = await pageWith(browser, "[data-slot=setup-stage]");
  // The opening has the first title, or the first step once it is over.
  await expect(page.locator("h1").first()).toBeAttached();
  const sentence = await holdOpening(page);
  await seen(WINDOW_TITLE);
  await inFront(WINDOW_TITLE);
  await picture(sentence === null ? "after-the-opening" : "opening");
  if (sentence !== null) {
    expect(sentence).toBe(BRAND_CLAIM[look.language]);
    await expect(page.locator("[data-step-action=primary]")).toHaveCount(0);
    await releaseOpening(page);
  }
  /** The step is on screen: its title, one way on, and nothing over it. */
  const arrive = async (title: string, label: string) => {
    await expect(page.locator("[data-opening]")).toHaveCount(0);
    await expect(page.locator("h1")).toHaveText(title);
    await expect(page.locator("[data-step-action=primary]")).toHaveCount(1);
    await expect(page.locator("[data-setup-scene]")).toHaveCount(1);
    await settled(page);
    await seen(WINDOW_TITLE);
    await inFront(WINDOW_TITLE);
    expect(
      await appWindow(CLIPBOARD_WINDOW_TITLE),
      "nothing opens the clipboard by itself",
    ).toBeNull();
    await picture(label);
    // Soft: the rest of the walk shows what else there is to see.
    expect
      .soft(await lettersWithoutAppFace(page), `${label}: the app's letters`)
      .toEqual([]);
    expect
      .soft(await titleFonts(page), `${label}: the title's font`)
      .toEqual([
        { familyName: expect.stringMatching(/^DM Sans/u), isCustomFont: true },
      ]);
  };
  const act = async (label: string) => {
    await click(
      WINDOW_TITLE,
      page.getByRole("button", { exact: true, name: label }),
    );
  };
  return { act, arrive, browser, folder, keep, page, picture };
};

type Walk = Awaited<ReturnType<typeof startWalk>>;

/** The app's own menu in the notification area, beside the last step's
 *  picture of it. */
const openTrayMenu = async ({ folder, keep, page, picture }: Walk) => {
  const drawn = await page
    .locator("[data-tray-menu] > div > span")
    .allInnerTexts();
  const { buttons: taskbar } = await desktop.ask("shellButtons", {
    className: TASKBAR_CLASS,
  });
  const chevron =
    taskbar.find(({ name }) => SHOW_HIDDEN_ICONS.test(name)) ??
    panic("The taskbar has no button for hidden icons.");
  await desktop.ask("click", middle(chevron));
  // The panel slides up; its icons are where they stay once two looks agree.
  let hidden: NativeElement[] = [];
  await expect
    .poll(
      async () => {
        const { buttons } = await desktop.ask("shellButtons", {
          className: HIDDEN_ICONS_CLASS,
        });
        const still = JSON.stringify(buttons) === JSON.stringify(hidden);
        hidden = buttons;
        return still && hidden.length > 0;
      },
      { message: "the hidden icons open" },
    )
    .toBe(true);
  await picture("hidden-icons");
  keep("notification-area.json", { hidden, taskbar });
  const icon =
    hidden.find(({ name }) => name === STATUS_ICON_NAME) ??
    panic(`No icon in the notification area is named "${STATUS_ICON_NAME}".`);
  const clock =
    taskbar.find(({ name }) => TASKBAR_CLOCK.test(name))?.name ??
    panic("The taskbar has no clock.");
  const drawnClock = (
    await page
      .locator("[data-tray-bar] > span:last-child > span:last-child")
      .innerText()
  ).replaceAll(DIRECTION_MARKS, "");
  expect(drawnClock, "the picture has a date").toMatch(/\d/u);
  expect(
    clock.replaceAll(DIRECTION_MARKS, ""),
    "the picture writes the date as the taskbar does",
  ).toContain(drawnClock);
  const { states } = await desktop.ask("openAppMenu", {
    ...middle(icon),
    milliseconds: MENU_WATCH_MS,
    path: path.join(folder, "tray-menu"),
  });
  keep("tray-menu.json", { drawn, states });
  const opened = states.findIndex(
    ({ menu }) => (menu?.entries?.length ?? 0) > 0,
  );
  expect(opened, "the app's menu opens").not.toBe(-1);
  expect(states.at(opened)?.after).toBeLessThan(MENU_OPENS_MS);
  const count = states.at(opened)?.menu?.entries?.length;
  expect(
    states.slice(opened).map(({ menu }) => menu?.entries?.length),
    "an open menu keeps its entries",
  ).toEqual(states.slice(opened).map(() => count));
  await desktop.ask("keys", { down: [KEY.escape], up: [KEY.escape] });
  await expect.poll(async () => (await desktop.ask("appMenu")).menu).toBeNull();
};

const finish = async ({ act, browser, picture }: Walk, done: string) => {
  await act(done);
  await expect.poll(async () => await appWindow(WINDOW_TITLE)).toBeNull();
  await picture("closed");
  expect(
    JSON.parse(readFileSync(appData("onboarding-v1.json"), "utf-8")),
  ).toEqual({ status: "completed" });
  expect(await desktop.ask("processes")).toEqual({ count: 1 });
  await browser.close();
};

for (const look of [
  { language: "en", mode: "light" },
  { language: "de", mode: "dark" },
  { language: "en", mode: "dark" },
  { language: "de", mode: "light" },
] as const satisfies readonly Look[]) {
  const name = `${look.language}-${look.mode}`;
  test(`setup with an account goes through every step ${name}`, async () => {
    const text = MESSAGES[look.language];
    const words = text.onboarding;
    const walk = await startWalk({ look, name });
    const { act, arrive, browser, keep, page, picture } = walk;

    const opened =
      (await appWindow(WINDOW_TITLE)) ?? panic("The window closed.");
    const screen = await desktop.ask("screen");
    keep("window.json", {
      opened,
      ratio: await page.evaluate(() => window.devicePixelRatio),
      screen,
      size: await page.evaluate(() => [window.innerWidth, window.innerHeight]),
      userAgent: await page.evaluate(() => navigator.userAgent),
    });
    expect(opened.width).toBeLessThanOrEqual(screen.work.width);
    expect(opened.height).toBeLessThanOrEqual(screen.work.height);
    expect(
      await page.evaluate(
        () => window.matchMedia("(prefers-color-scheme: dark)").matches,
      ),
    ).toBe(look.mode === "dark");

    await arrive(words.connectTitle, "connect");
    await act(words.connectSignIn);
    const approval = await pageWith(browser, "#connectBtn");
    await expect(approval.locator("#connectBtn")).toBeVisible();
    await picture("approve");
    expect.soft(await lettersWithoutAppFace(approval)).toEqual([]);
    await click(
      text.dialog.accountWindowTitle,
      approval.locator("#connectBtn"),
    );
    await expect
      .poll(async () => await appWindow(text.dialog.accountWindowTitle))
      .toBeNull();
    // The browser stays open: the app comes back over it by itself.
    await seen(WINDOW_TITLE);
    await inFront(WINDOW_TITLE);
    await picture("after-approval");
    await desktop.ask("closeBrowser");
    const step = page.getByRole("main");
    await expect(step.getByText(ACCOUNT_NAME)).toBeVisible();
    await expect(step.getByText(ORGANIZATION_NAME)).toBeVisible();
    await arrive(words.connectTitle, "connected");
    await act(words.continue);
    await arrive(words.tryTitle, "try-it");
    await act(words.continue);

    const primary = page.locator("[data-step-action=primary]");
    await arrive(words.dictationSetup.microphone.title, "dictation-microphone");
    await act(words.back);
    await arrive(words.tryTitle, "try-it-again");
    await act(words.continue);
    await arrive(
      words.dictationSetup.microphone.title,
      "dictation-microphone-again",
    );
    await click(WINDOW_TITLE, primary);
    await expect(
      page.locator("[data-dictation-screen=transcription]"),
    ).toBeVisible();
    await expect(primary).toBeEnabled();
    await settled(page);
    await picture("dictation-transcription");
    expect
      .soft(
        await page
          .locator("main [data-slot=scroll-area-viewport]")
          .evaluate((cards) => cards.scrollHeight - cards.clientHeight),
        "the choices fit the window",
      )
      .toBeLessThanOrEqual(0);
    await click(WINDOW_TITLE, primary);
    await arrive(words.dictationSetup.cleanup.title, "dictation-cleanup");
    const cleanup = page.getByRole("switch");
    await expect(cleanup).toBeChecked();
    await click(WINDOW_TITLE, cleanup);
    await expect(cleanup).not.toBeChecked();
    await settled(page);
    await picture("dictation-cleanup-off");
    await click(WINDOW_TITLE, cleanup);
    await expect(cleanup).toBeChecked();
    await click(WINDOW_TITLE, primary);
    await arrive(words.howActivity, "activity");
    await click(WINDOW_TITLE, primary);
    await arrive(words.activitySetup.details.title, "activity-details");
    await click(
      WINDOW_TITLE,
      page.getByText(words.activitySetup.details.choices.withDetails, {
        exact: true,
      }),
    );
    await expect(primary).toBeEnabled();
    await settled(page);
    await picture("activity-details-chosen");
    await click(WINDOW_TITLE, primary);
    await arrive(words.doneTitle, "done");
    await openTrayMenu(walk);
    await finish(walk, words.done);
  });
}

for (const mode of ["light", "dark"] as const) {
  test(`setup without an account ends with the shortcut itself ${mode}`, async () => {
    const words = MESSAGES.en.onboarding;
    const walk = await startWalk({
      look: { language: "en", mode },
      name: `without-account-${mode}`,
    });
    const { act, arrive, browser, page, picture } = walk;
    await arrive(words.connectTitle, "connect");
    await act(words.skip);
    await arrive(words.tryTitle, "try-it");
    await desktop.ask("keys", { down: [KEY.control, KEY.shift], up: [] });
    try {
      await settled(page);
      await picture("shortcut-held");
      await desktop.ask("keys", { down: [KEY.v], up: [KEY.v] });
    } finally {
      await desktop.ask("keys", { down: [], up: [KEY.shift, KEY.control] });
    }
    await expect(page.locator("h1")).toHaveText(words.doneTitle);
    await settled(page);
    await seen(CLIPBOARD_WINDOW_TITLE);
    await inFront(CLIPBOARD_WINDOW_TITLE);
    const clipboard = await pageWith(browser, "input[role=searchbox]");
    // The welcome comes with the history, so an empty history was read.
    await expect(
      clipboard.getByText(MESSAGES.en.clipboard.emptyDescription, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      clipboard.getByText(MESSAGES.en.clipboard.welcomeTitle),
    ).toHaveCount(0);
    await picture("after-the-shortcut");
    // One Escape puts the clipboard away and gives setup the keys back.
    await desktop.ask("keys", { down: [KEY.escape], up: [KEY.escape] });
    await expect
      .poll(async () => await appWindow(CLIPBOARD_WINDOW_TITLE))
      .toBeNull();
    await picture("after-escape");
    await arrive(words.doneTitle, "done");
    await openTrayMenu(walk);
    await finish(walk, words.done);
  });
}

test("the installed app carries the licence of every typeface it ships", () => {
  const licences = readdirSync(TYPEFACES).filter((file) =>
    file.endsWith(".txt"),
  );
  expect(licences.length).toBeGreaterThan(0);
  for (const file of licences) {
    expect(readFileSync(installed("licences", file), "utf-8"), file).toBe(
      readFileSync(path.join(TYPEFACES, file), "utf-8"),
    );
  }
});
