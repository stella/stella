import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { UI_LOCALES } from "@stll/locales";
import {
  findLooseParts,
  findSetupFaults,
  readMainActionPlace,
} from "@stll/ui/setup-screen-checks";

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
import { emitTauriEvent, tauriInvocations } from "./tauri-ipc";

// What `conventions-ux` asks of every setup screen, measured on the rendered
// window by the checks every surface shares, and what only this app's setup
// has.

/** The screens of the tour; the others open on their own. */
const TOUR_SCREENS = ONBOARDING_SCREENS.filter(({ snapshot }) => {
  const mode: { type: string } = snapshot.mode;
  return mode.type === "tour";
});

/** Every language the app ships, on both systems. */
const EVERY_LANGUAGE = UI_LOCALES.flatMap((language) =>
  (["mac", "windows"] as const).map((platform) => ({ language, platform })),
);

/** The film says its words one by one before it cleans them. */
const FILM_TIMEOUT_MS = 10_000;
/** Shorter than any frame of the film. */
const FILM_STEP_MS = 200;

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

const screenIn = (page: Page) => page.locator("body");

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
        await expect(page.locator("[data-setup-scene]")).toHaveCount(1);
        expect.soft(await findSetupFaults(screenIn(page)), name).toEqual([]);
        places.add(await readMainActionPlace(screenIn(page)));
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
  // Who decided stands where the answer says what it means.
  await expect(answer).toContainText(en.onboarding.setByOrganization);
  await expect(answer).not.toContainText(
    en.onboarding.dictationSetup.transcription.cloudBody,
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
  expect(await findLooseParts(screenIn(page))).toEqual([]);
  await row.getByRole("button", { name: en.dictation.microphone.test }).click();
  const testStarts = async () =>
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_test_microphone_start",
    );
  await expect.poll(testStarts).toHaveLength(1);
  const testId = (await testStarts())[0]?.args["testId"];
  await emitTauriEvent(page, "dictation-microphone-level", {
    testId,
    device: "AirPods Pro 3",
    finished: false,
    levelDb: -20,
    peakDb: -14,
    status: "hearing",
  });
  await expect(row.getByText(en.dictation.microphone.hearing)).toBeVisible();
  expect(await findLooseParts(screenIn(page))).toEqual([]);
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
