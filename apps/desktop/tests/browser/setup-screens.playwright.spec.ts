import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { UI_LOCALES } from "@stll/locales";

import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { longestMessage, messageIn } from "../catalog-messages";
import {
  ONBOARDING_SCREENS,
  openOnboardingWindow,
  unexpectedNativeCalls,
  wordingForAnotherSystem,
} from "./desktop-window-harness";
import { bubbleFaults } from "./dictation-bubble";
import {
  CONNECTED_ACCOUNT,
  DICTATION_READY,
} from "./fixtures/desktop-window-snapshots";
import { emitTauriEvent } from "./tauri-ipc";

// What `conventions-ux` asks of every setup screen, measured on the rendered
// window: a title read at a glance, one line that says why, a picture of the
// product, and one main action that never moves.

/** The screens of the tour; the others open on their own. */
const TOUR_SCREENS = ONBOARDING_SCREENS.filter(({ snapshot }) => {
  const mode: { type: string } = snapshot.mode;
  return mode.type === "tour";
});

/** Every language the app ships, on both systems. */
const EVERY_LANGUAGE = UI_LOCALES.flatMap((language) =>
  (["mac", "windows"] as const).map((platform) => ({ language, platform })),
);

/** How much larger the title is than the text under it. */
const TITLE_STEP = 1.8;
const MAX_TITLE_LINES = 2;
const MAX_REASON_LINES = 2;
/** The least of the stage a picture covers; less reads as empty. */
const MIN_PICTURE_SHARE = 0.2;
/** The film says its words one by one before it cleans them. */
const FILM_TIMEOUT_MS = 10_000;
/** Shorter than any frame of the film. */
const FILM_STEP_MS = 200;

const measure = async (page: Page) =>
  await page.evaluate(() => {
    const lines = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set(
        [...range.getClientRects()].map(({ bottom }) => Math.round(bottom)),
      ).size;
    };
    const title = document.querySelector("h1");
    const reason = title?.nextElementSibling;
    const stage = document.querySelector("[data-slot=setup-stage]");
    if (!title || !reason || !stage) {
      return null;
    }
    const field = stage.getBoundingClientRect();
    // The part of each piece inside the stage: a piece may run off its edge.
    const pictures = [...stage.querySelectorAll("[data-setup-scene] > *")].map(
      (piece) => {
        const box = piece.getBoundingClientRect();
        const width =
          Math.min(box.right, field.right) - Math.max(box.left, field.left);
        const height =
          Math.min(box.bottom, field.bottom) - Math.max(box.top, field.top);
        return (
          (Math.max(0, width) * Math.max(0, height)) /
          (field.width * field.height)
        );
      },
    );
    const size = (element: Element) =>
      Number.parseFloat(getComputedStyle(element).fontSize);
    return {
      actions: [...document.querySelectorAll("[data-step-action=primary]")].map(
        (action) => {
          const { bottom, right } = action.getBoundingClientRect();
          return { bottom: Math.round(bottom), right: Math.round(right) };
        },
      ),
      picture: Math.max(0, ...pictures),
      reasonLines: lines(reason),
      titleLines: lines(title),
      titleStep: size(title) / size(reason),
    };
  });

/** Parts of a card that were put in it but not composed with it: a button
 *  with nothing beside it on its line, and a value cut off by its own field.
 *  A card is a rounded, bordered box that holds text and a control. */
const looseParts = async (page: Page) =>
  await page.evaluate(() => {
    const isBox = (element: Element) => {
      const style = getComputedStyle(element);
      return (
        Number.parseFloat(style.borderTopWidth) > 0 &&
        Number.parseFloat(style.borderTopLeftRadius) > 0
      );
    };
    const cardOf = (control: Element) => {
      let element = control.parentElement;
      while (element && !isBox(element)) {
        element = element.parentElement;
      }
      return element;
    };
    const loose: string[] = [];
    for (const control of document.querySelectorAll(
      "main button, main [role=combobox]",
    )) {
      const card = cardOf(control);
      if (!card) {
        continue;
      }
      const name = control.textContent.trim();
      const { bottom, top } = control.getBoundingClientRect();
      const middle = (top + bottom) / 2;
      const texts = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      let accompanied = false;
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        if (control.contains(node) || !node.textContent?.trim()) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        accompanied ||= [...range.getClientRects()].some(
          (line) => line.top < bottom && line.bottom > top,
        );
      }
      if (!accompanied && middle > 0) {
        loose.push(`alone on its line: ${name}`);
      }
      const cut = [control, ...control.querySelectorAll("*")].some(
        (part) =>
          part.scrollWidth > part.clientWidth + 1 &&
          getComputedStyle(part).textOverflow === "ellipsis",
      );
      if (cut) {
        loose.push(`cut off: ${name}`);
      }
    }
    return loose;
  });

/** How each row with an icon tile is drawn: its tile, its edge and the size
 *  of its title. Rows on one screen are drawn one way. */
const rowLooks = async (page: Page) =>
  await page.evaluate(() => {
    const isTile = (element: Element) => {
      const { height, width } = element.getBoundingClientRect();
      return (
        width >= 24 &&
        width <= 48 &&
        Math.abs(width - height) < 1 &&
        !element.textContent.trim() &&
        element.closest("button, kbd, label, svg") === null &&
        (element.matches("img") || element.querySelector("img, svg") !== null)
      );
    };
    const tiles = [...document.querySelectorAll("main *")].filter(
      (element) =>
        isTile(element) &&
        element.nextElementSibling !== null &&
        !(element.parentElement && isTile(element.parentElement)),
    );
    return [
      ...new Set(
        tiles.map((tile) => {
          // The row's title is the first text beside its tile.
          const title = [
            ...(tile.nextElementSibling?.querySelectorAll("*") ?? []),
          ].find(
            ({ children, textContent }) =>
              children.length === 0 && textContent.trim() !== "",
          );
          const size = title ? getComputedStyle(title).fontSize : "no text";
          const { left, width } = tile.getBoundingClientRect();
          const kind = tile.matches("img") ? "picture" : "tile";
          return `${kind} ${Math.round(width)} at ${Math.round(left)}, title ${size}`;
        }),
      ),
    ];
  });

/** Cards whose edges are not the title's and the main action's. A card is a
 *  filled box with a solid border, outside the picture and the controls. */
const cardsOffTheEdge = async (page: Page) =>
  await page.evaluate(() => {
    const action = document.querySelector("[data-step-action=primary]");
    const title = document.querySelector("h1");
    if (!action || !title) {
      return ["no title or main action"];
    }
    const rtl = getComputedStyle(document.documentElement).direction === "rtl";
    const edges = (element: Element) => {
      const { left, right } = element.getBoundingClientRect();
      return rtl ? { end: left, start: right } : { end: right, start: left };
    };
    const isCard = (element: Element) => {
      const {
        backgroundColor,
        borderLeftStyle,
        borderLeftWidth,
        borderRightWidth,
      } = getComputedStyle(element);
      return (
        borderLeftStyle === "solid" &&
        Number.parseFloat(borderLeftWidth) > 0 &&
        Number.parseFloat(borderRightWidth) > 0 &&
        backgroundColor !== "rgba(0, 0, 0, 0)" &&
        element.getBoundingClientRect().width > 0 &&
        element.closest("a, button, input, kbd, [data-setup-scene]") === null
      );
    };
    const cards = [...document.querySelectorAll("main *")].filter(isCard);
    const { start } = edges(title);
    const { end } = edges(action);
    return cards
      .filter(
        (card) =>
          !cards.some((other) => other !== card && other.contains(card)),
      )
      .map(edges)
      .filter(
        (card) =>
          Math.abs(card.start - start) >= 1 || Math.abs(card.end - end) >= 1,
      )
      .map(
        (card) =>
          `a card from ${card.start} to ${card.end}, the column from ${start} to ${end}`,
      );
  });

/** What of the picture leaves the stage or is cut short. */
const pictureFaults = async (page: Page) =>
  await page.evaluate(() => {
    const stage = document.querySelector("[data-slot=setup-stage]");
    const scene = stage?.querySelector("[data-setup-scene]");
    if (!stage || !scene) {
      return ["no picture"];
    }
    const { bottom, left, right, top } = stage.getBoundingClientRect();
    return [...scene.querySelectorAll("*")].flatMap((part) => {
      const place = part.getBoundingClientRect();
      const words = part.textContent.trim();
      if (
        place.left < left ||
        place.right > right ||
        place.top < top ||
        place.bottom > bottom
      ) {
        return [`off the stage: ${part.tagName} ${words}`];
      }
      return part.scrollWidth > part.clientWidth + 1 &&
        getComputedStyle(part).overflowX !== "visible"
        ? [`cut short: ${words}`]
        : [];
    });
  });

/** Text on a see-through panel that has only the glass behind it. */
const seeThroughText = async (page: Page) =>
  await page.evaluate(() => {
    const stage = document.querySelector("[data-slot=setup-stage]");
    if (!stage) {
      return ["no stage"];
    }
    const probe = document.createElement("canvas").getContext("2d", {
      willReadFrequently: true,
    });
    const opacityOf = (element: Element) => {
      if (!probe) {
        return 0;
      }
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = getComputedStyle(element).backgroundColor;
      probe.fillRect(0, 0, 1, 1);
      return (probe.getImageData(0, 0, 1, 1).data[3] ?? 0) / 255;
    };
    const found: string[] = [];
    const texts = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const text = node.textContent?.trim();
      if (!text) {
        continue;
      }
      let seeThrough = false;
      let solid = false;
      let element = node.parentElement;
      while (element && element !== stage && !solid) {
        const opacity = opacityOf(element);
        solid = opacity >= 0.95;
        seeThrough ||= opacity > 0 && !solid;
        element = element.parentElement;
      }
      if (seeThrough && !solid) {
        found.push(text);
      }
    }
    return found;
  });

for (const [platform, language] of [
  ["mac", "en"],
  ["mac", "de"],
  ["windows", "de"],
] as const) {
  test(`setup screens lead with a short title, its reason and a picture, and keep one main action in place (${platform} ${language})`, async ({
    context,
  }) => {
    // timeout: opens every setup screen in turn, each in a window of its own.
    test.slow();
    const places = new Set<string>();
    for (const { name, snapshot } of TOUR_SCREENS) {
      await test.step(name, async () => {
        const page = await context.newPage();
        await openOnboardingWindow(page, snapshot, {
          language,
          platform,
          scheme: "light",
        });
        await expect(page.locator("[data-step-action=primary]")).toHaveCount(1);
        await expect(page.locator("[data-setup-scene]")).toHaveCount(1);
        expect.soft(await looseParts(page), name).toEqual([]);
        expect.soft(await seeThroughText(page), name).toEqual([]);
        expect.soft(await cardsOffTheEdge(page), name).toEqual([]);
        const looks = await rowLooks(page);
        expect.soft(looks, looks.join("; ")).toHaveLength(looks.length && 1);
        const screen = await measure(page);
        expect.soft(screen, name).not.toBeNull();
        if (screen === null) {
          return;
        }
        expect
          .soft(screen.titleLines, name)
          .toBeLessThanOrEqual(MAX_TITLE_LINES);
        expect
          .soft(screen.reasonLines, name)
          .toBeLessThanOrEqual(MAX_REASON_LINES);
        expect.soft(screen.titleStep, name).toBeGreaterThanOrEqual(TITLE_STEP);
        expect
          .soft(screen.picture, name)
          .toBeGreaterThanOrEqual(MIN_PICTURE_SHARE);
        for (const place of screen.actions) {
          places.add(JSON.stringify(place));
        }
        await page.close();
      });
    }
    expect([...places], "the main action moved between screens").toHaveLength(
      1,
    );
  });
}

const screenOf = (step: string) =>
  TOUR_SCREENS.find(({ snapshot }) => snapshot.step === step)?.snapshot ??
  panic(`No setup screen shows ${step}.`);

const ENGLISH = { language: "en", platform: "mac", scheme: "light" } as const;

/** What each screen may ask for; every other screen asks for nothing. */
const ASKED_ON: Partial<Record<string, readonly string[]>> = {
  dictation: ["microphone", "accessibility"],
  done: ["notifications", "openAtLogin"],
};

test("a permission is asked only on the screen of the feature that uses it", async ({
  context,
}) => {
  // timeout: opens every setup screen in turn, each in a window of its own.
  test.slow();
  for (const { snapshot } of TOUR_SCREENS) {
    const page = await context.newPage();
    await openOnboardingWindow(page, snapshot, ENGLISH);
    const rows = page.locator("main [data-permission]");
    const asked = ASKED_ON[snapshot.step] ?? [];
    // The rows come with the app's answer about the device, after the title.
    await expect(rows, snapshot.step).toHaveCount(asked.length);
    expect(
      await rows.evaluateAll((elements: HTMLElement[]) =>
        elements.map(({ dataset }) => dataset["permission"]),
      ),
      snapshot.step,
    ).toEqual(asked);
    await page.close();
  }
  expect(TOUR_SCREENS.map(({ snapshot }) => snapshot.step)).toEqual(
    expect.arrayContaining(Object.keys(ASKED_ON)),
  );
});

test("a setting the organization decided says so instead of looking broken", async ({
  page,
}) => {
  await openOnboardingWindow(page, screenOf("dictation"), {
    ...ENGLISH,
    dictation: {
      ...DICTATION_READY,
      cloudAccess: "managed",
      destination: "local",
      destinationChosen: true,
    },
  });
  await page
    .getByRole("button", { exact: true, name: en.onboarding.continue })
    .click();
  const answer = page.locator("label", {
    hasText: en.onboarding.dictationSetup.transcription.cloudTitle,
  });
  await expect(answer.getByRole("radio")).toBeDisabled();
  await expect(answer.getByRole("note")).toHaveText(
    en.onboarding.setByOrganization,
  );
});

/** How far the screen's cards run past its scrolling area, and how much of
 *  that the area knows of: it fades at the edge by as much. */
const cardsOverflow = async (page: Page) =>
  await page
    .locator("main [data-slot=scroll-area-viewport]")
    .evaluate((viewport) => {
      const style = getComputedStyle(viewport);
      const known = style.getPropertyValue("--scroll-area-overflow-y-end");
      return {
        below: viewport.scrollHeight - viewport.clientHeight,
        fades: style.maskImage === "none" ? 0 : Number.parseFloat(known),
      };
    });

const continueSetup = async (page: Page, language: string) => {
  await page
    .getByRole("button", {
      exact: true,
      name: messageIn(language, "onboarding.continue"),
    })
    .click();
};

const openTranscription = async (
  page: Page,
  options: Parameters<typeof openOnboardingWindow>[2],
) => {
  await openOnboardingWindow(page, screenOf("dictation"), options);
  await continueSetup(page, options.language);
  await expect(page.getByRole("radio").first()).toBeVisible();
};

/** Opens the screen that asks about cleanup. */
const openCleanup = async (page: Page, language: string = ENGLISH.language) => {
  await openTranscription(page, { ...ENGLISH, language });
  await continueSetup(page, language);
  await expect(page.getByRole("switch")).toBeVisible();
};

test("a browser context that shows one language refuses a second", async ({
  context,
  page,
}) => {
  await openOnboardingWindow(page, screenOf("connect"), ENGLISH);
  const second = await context.newPage();
  await expect(
    openOnboardingWindow(second, screenOf("connect"), {
      ...ENGLISH,
      language: "de",
    }),
  ).rejects.toThrow("Open each language in a context of its own.");
});

const MISSING = { status: "missing" } as const;
const DOWNLOADING = { received: 1, status: "downloading", total: 1 } as const;
const NO_CLOUD_MODEL = { defaultModelId: null, models: [] } as const;

/** The transcription screen with each line that comes and goes, then the
 *  cleanup screen after it. Every state says which text it is here for. */
const DICTATION_SCREENS_AT_THEIR_TALLEST = [
  {
    cleanup: "onboarding.dictationSetup.cleanup.cloud",
    options: { dictation: { ...DICTATION_READY, model: MISSING } },
    transcription: "onboarding.dictationSetup.transcription.cloudBody",
  },
  {
    cleanup: "onboarding.dictationSetup.cleanup.computer",
    options: {
      dictation: {
        ...DICTATION_READY,
        cleanupComputerMiss: null,
        model: DOWNLOADING,
      },
    },
    transcription: "onboarding.dictationSetup.transcription.cloudBody",
  },
  {
    cleanup: "onboarding.dictationSetup.cleanup.cloud",
    options: {
      cloudModels: { ...NO_CLOUD_MODEL, unavailable: "region" },
      dictation: { ...DICTATION_READY, model: MISSING },
    },
    transcription: "dictation.destination.unavailableRegion",
  },
  {
    cleanup: "onboarding.dictationSetup.cleanup.computer",
    options: {
      cloudModels: { ...NO_CLOUD_MODEL, unavailable: "provider" },
      dictation: {
        ...DICTATION_READY,
        cleanupComputerMiss: null,
        model: DOWNLOADING,
      },
    },
    transcription: "dictation.destination.unavailableProvider",
  },
] as const;

for (const { language, platform } of EVERY_LANGUAGE) {
  test(`where speech is transcribed and cleaned up fits the window (${language}, ${platform})`, async ({
    context,
  }) => {
    for (const {
      cleanup,
      options,
      transcription,
    } of DICTATION_SCREENS_AT_THEIR_TALLEST) {
      const page = await context.newPage();
      await openTranscription(page, {
        cloudModels: "cloudModels" in options ? options.cloudModels : undefined,
        dictation: { ...options.dictation, destinationChosen: true },
        language,
        platform,
        scheme: "light",
      });
      const shown = page.locator("main");
      await expect(
        shown.getByText(messageIn(language, transcription)),
      ).toBeAttached();
      expect
        .soft((await cardsOverflow(page)).below, transcription)
        .toBeLessThanOrEqual(0);
      expect.soft(await bubbleFaults(page), transcription).toEqual([]);
      // The name of the place stands beside the bubble.
      expect
        .soft(
          await page
            .locator("*:has(> section[data-film])")
            .evaluate((row) => row.scrollWidth - row.clientWidth),
          transcription,
        )
        .toBeLessThanOrEqual(0);
      await continueSetup(page, language);
      await expect(
        shown.getByText(messageIn(language, cleanup)),
      ).toBeAttached();
      expect
        .soft((await cardsOverflow(page)).below, cleanup)
        .toBeLessThanOrEqual(0);
      await page.close();
    }
  });
}

test("cards that outgrow the window fade at the edge", async ({ page }) => {
  await openTranscription(page, {
    ...ENGLISH,
    cloudModels: { defaultModelId: null, models: [], unavailable: "region" },
    dictation: {
      ...DICTATION_READY,
      destinationChosen: true,
      model: { status: "failed" },
    },
  });
  // More than any state shows, so the edge is there to see.
  await page.locator("main").evaluate((main) => {
    const cards = main.querySelector(
      "[data-slot=scroll-area-viewport] > * > *:first-child",
    );
    cards?.parentElement?.append(cards.cloneNode(true));
  });
  await expect
    .poll(async () => (await cardsOverflow(page)).below)
    .toBeGreaterThan(0);
  const { below } = await cardsOverflow(page);
  await expect.poll(async () => (await cardsOverflow(page)).fades).toBe(below);
});

test("the picture follows a choice at once", async ({ page }) => {
  await openCleanup(page);
  const dictated = page.locator("[data-slot=setup-stage] [data-dictated-text]");
  await expect(dictated).toHaveAttribute("data-dictated-text", "clean");
  const dropped = dictated.locator("[data-spoken-word=dropped]");
  await expect(dropped.first()).toBeHidden();
  await page.getByRole("switch", { name: en.dictation.cleanup.title }).click();
  await expect(dictated).toHaveAttribute("data-dictated-text", "heard");
  await expect(dropped.first()).toBeVisible();
});

test("only the cleanup screen's picture takes words away", async ({ page }) => {
  await openOnboardingWindow(page, screenOf("dictation"), ENGLISH);
  const words = page.locator("[data-dictated-text] [data-spoken-word]");
  const taken = page.locator("[data-spoken-word=dropped]");
  await expect(words.first()).toBeVisible();
  await expect(taken).toHaveCount(0);
  await continueSetup(page, ENGLISH.language);
  await expect(page.getByRole("radio").first()).toBeVisible();
  await expect(words.first()).toBeVisible();
  await expect(taken).toHaveCount(0);
  await continueSetup(page, ENGLISH.language);
  await expect(taken).not.toHaveCount(0);
});

test("the microphone's row stays one row while it is chosen and tried", async ({
  page,
}) => {
  await openOnboardingWindow(page, screenOf("dictation"), ENGLISH);
  const row = page.locator("[data-permission=microphone]");
  const height = async () => (await row.boundingBox())?.height ?? 0;
  const asked = await height();
  await row.getByRole("button", { name: en.settings.permissionAllow }).click();
  await expect(row.getByRole("combobox")).toBeVisible();
  expect(await looseParts(page)).toEqual([]);
  await row.getByRole("button", { name: en.dictation.microphone.test }).click();
  await emitTauriEvent(page, "dictation-microphone-level", {
    device: "AirPods Pro 3",
    finished: false,
    levelDb: -20,
    peakDb: -14,
    status: "hearing",
  });
  await expect(row.getByText(en.dictation.microphone.hearing)).toBeVisible();
  expect(await looseParts(page)).toEqual([]);
  expect(Math.abs((await height()) - asked)).toBeLessThanOrEqual(2);
});

test("the sample dictation is said word by word, then loses what was taken back", async ({
  page,
}) => {
  await openCleanup(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const dictated = page.locator("[data-dictated-text]");
  const words = dictated.locator("[data-spoken-word]");
  await expect(dictated).toHaveAttribute("data-dictated-text", "heard");
  await expect(words.first()).toHaveText(
    en.onboarding.scenes.heard.split(" ").at(0) ?? "",
  );
  await expect(dictated).toHaveAttribute("data-dictated-text", "clean", {
    timeout: FILM_TIMEOUT_MS,
  });
  await expect
    .poll(async () =>
      (
        await dictated.locator("[data-spoken-word=kept]").allTextContents()
      ).join(" "),
    )
    .toBe(en.onboarding.scenes.typed);
});

for (const language of UI_LOCALES) {
  test(`the sample dictation keeps its size from the first word to the last (${language})`, async ({
    page,
  }) => {
    await openCleanup(page, language);
    // The test, not the computer's speed, moves the film on.
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(FILM_STEP_MS);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const dictated = page.locator("[data-dictated-text]");
    await expect(dictated).toHaveAttribute("data-dictated-text", "heard");
    const shown = async () => {
      const [faults, { size, state }] = await Promise.all([
        bubbleFaults(page),
        page.evaluate(() => {
          const sizeOf = (selector: string) => {
            const box = document
              .querySelector(selector)
              ?.getBoundingClientRect();
            // Less than a tenth of a pixel is rounding.
            return box === undefined
              ? null
              : `${box.width.toFixed(1)} by ${box.height.toFixed(1)}`;
          };
          return {
            size: {
              bubble: sizeOf("section[data-film]"),
              sentence: sizeOf("[data-dictated-text]"),
            },
            state: document.querySelector<HTMLElement>("[data-dictated-text]")
              ?.dataset["dictatedText"],
          };
        }),
      ]);
      expect(faults, state ?? "").toEqual([]);
      expect(Object.values(size), state ?? "").not.toContain(null);
      return { size, state };
    };
    const first = await shown();
    const states = [first.state];
    while (states.at(-1) !== "clean") {
      await page.clock.runFor(FILM_STEP_MS);
      const { size, state } = await shown();
      expect(size, state ?? "").toEqual(first.size);
      if (state !== states.at(-1)) {
        states.push(state);
      }
    }
    expect(states).toEqual(["heard", "dropping", "clean"]);
  });
}

test("the words taken back are seen crossed out before they go", async ({
  page,
}) => {
  await openCleanup(page);
  const crossedOut = page.evaluate(
    async () =>
      await new Promise<{ line: string; opacity: string }[]>((resolve) => {
        // Reads the words as they change, before any time has passed.
        const change = new MutationObserver(() => {
          const words = document.querySelectorAll(
            "[data-dictated-text=dropping] [data-spoken-word=dropped]",
          );
          if (words.length === 0) {
            return;
          }
          change.disconnect();
          resolve(
            Array.from(words, (word) => {
              const { opacity, textDecorationLine } = getComputedStyle(word);
              return { line: textDecorationLine, opacity };
            }),
          );
        });
        change.observe(document, {
          attributes: true,
          childList: true,
          subtree: true,
        });
      }),
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const words = await crossedOut;
  expect(words).toEqual(
    words.map(() => ({ line: "line-through", opacity: "1" })),
  );
});

test("this computer and stella are drawn apart until they are connected", async ({
  context,
  page,
}) => {
  const line = page.locator("[data-setup-connection]");
  const connect = screenOf("connect");
  await openOnboardingWindow(page, connect, ENGLISH);
  await expect(line).toHaveAttribute("data-setup-connection", "apart");
  await page.getByRole("button", { name: en.onboarding.connectSignIn }).click();
  await expect(line).toHaveAttribute("data-setup-connection", "waiting");

  const linked = await context.newPage();
  await openOnboardingWindow(linked, { ...connect, linked: true }, ENGLISH);
  await expect(linked.locator("[data-setup-connection]")).toHaveAttribute(
    "data-setup-connection",
    "joined",
  );
});

// These languages inflect the name within a sentence such as "Transcribe
// with …"; as a label it stands uninflected.
for (const { language, name } of [
  { language: "de", name: "Dieser Computer" },
  { language: "et", name: "See arvuti" },
  { language: "lt", name: "Šis kompiuteris" },
  { language: "lv", name: "Šis dators" },
] as const) {
  test(`the picture labels this computer as a label is written (${language})`, async ({
    page,
  }) => {
    await openOnboardingWindow(page, screenOf("connect"), {
      ...ENGLISH,
      language,
    });
    await expect(
      page.locator("[data-setup-scene]").getByText(name, { exact: true }),
    ).toBeVisible();
  });
}

test("the connect step says who is connected and for which organization", async ({
  page,
}) => {
  await openOnboardingWindow(
    page,
    { ...screenOf("connect"), linked: true },
    ENGLISH,
  );
  const main = page.getByRole("main");
  await expect(
    main.getByText(CONNECTED_ACCOUNT.name, { exact: true }),
  ).toBeVisible();
  await expect(
    main.getByText(CONNECTED_ACCOUNT.organization, { exact: true }),
  ).toBeVisible();
  await expect(
    main.getByText(en.onboarding.connectConnected, { exact: true }),
  ).toBeVisible();
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

test("an account that could not be read is said so and read again on request", async ({
  page,
}) => {
  let readable = false;
  await openOnboardingWindow(
    page,
    { ...screenOf("connect"), linked: true },
    {
      ...ENGLISH,
      connectedAccount: () => (readable ? CONNECTED_ACCOUNT : null),
    },
  );
  const main = page.getByRole("main");
  const failure = main.getByRole("alert");
  await expect(failure).toHaveText(en.onboarding.connectAccountUnread);
  // The step itself goes on: the link stands, only its name is missing.
  await expect(
    main.getByRole("button", { name: en.onboarding.continue }),
  ).toBeEnabled();
  readable = true;
  await main.getByRole("button", { name: en.onboarding.tryAgain }).click();
  await expect(failure).toHaveCount(0);
  await expect(
    main.getByText(CONNECTED_ACCOUNT.name, { exact: true }),
  ).toBeVisible();
});

for (const [platform, details] of [
  ["mac", en.activity.disclosure.recorded.detailsMac],
  ["windows", en.activity.disclosure.recorded.detailsPc],
] as const) {
  test(`what Activity records is told in the words of the system it runs on (${platform})`, async ({
    page,
  }) => {
    await openOnboardingWindow(page, screenOf("activity"), {
      ...ENGLISH,
      platform,
    });
    await page
      .getByRole("button", { name: en.onboarding.activityDisclosureTitle })
      .click();
    await expect(page.getByText(details, { exact: true })).toBeVisible();
    expect(await wordingForAnotherSystem(page, platform)).toEqual([]);
  });
}

for (const { language, platform } of EVERY_LANGUAGE) {
  test(`the Activity picture fits the stage (${language}, ${platform})`, async ({
    page,
  }) => {
    await openOnboardingWindow(page, screenOf("activity"), {
      language,
      platform,
      scheme: "light",
    });
    expect(await pictureFaults(page)).toEqual([]);
  });
}

test("the Activity picture fits the longest words of any language together", async ({
  page,
}) => {
  await openOnboardingWindow(page, screenOf("activity"), ENGLISH);
  const words = {
    [en.activity.welcomePreviewMatter]: longestMessage(
      "activity.welcomePreviewMatter",
    ),
    [en.onboarding.activityStoryDraft]: longestMessage(
      "onboarding.activityStoryDraft",
    ),
    [en.onboarding.scenes.entry]: longestMessage("onboarding.scenes.entry"),
  };
  const replaced = await page
    .locator("[data-setup-scene]")
    .evaluate((scene, longer) => {
      const texts = document.createTreeWalker(scene, NodeFilter.SHOW_TEXT);
      let count = 0;
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        const other = longer[node.textContent ?? ""];
        if (other !== undefined) {
          node.textContent = other;
          count += 1;
        }
      }
      return count;
    }, words);
  expect(replaced).toBe(Object.keys(words).length);
  expect(await pictureFaults(page)).toEqual([]);
});
