import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { UI_LOCALES } from "@stll/locales";

import { isShownStage, STAGE_LABELS } from "../../src/dictation/preview-stages";
import type { PreviewStage } from "../../src/dictation/preview-stages";
import { messageIn } from "../catalog-messages";
import { bubbleFaults } from "./dictation-bubble";
import { MICROPHONES } from "./fixtures/desktop-window-snapshots";
import {
  emitTauriEvent,
  installTauriIpc,
  tauriInvocations,
  unexpectedTauriCalls,
} from "./tauri-ipc";

/** Mirrors `WIDTH` and `HEIGHT` in `dictation_preview.rs`. */
const PANEL = { width: 380, height: 176 } as const;
const CHANGED_EVENT = "dictation-preview-changed";
/** Where a spec puts the snapshot the native side answers with next. */
const SNAPSHOT_GLOBAL = "__dictationPreviewSnapshot";
const INPUTS_GLOBAL = "__dictationPreviewInputs";
const INPUTS = {
  ...MICROPHONES,
  chosen: "coreaudio:AA-BB-CC:input",
  defaultName: "Built-in Microphone",
};

type Snapshot = {
  floating?: boolean;
  id?: number;
  paused?: boolean;
  menuOpen?: boolean;
  switchFailure?: "lidClosed" | "microphone" | null;
  activeChoice?: string;
  icon?: string;
  noSoundDevice?: string;
  awaitingSound?: boolean;
  stage: PreviewStage;
  text: string;
  anchor: "top" | "bottom";
  /** Present for a tap hint or locked dictation. */
  finishKey?: string;
  /** Absent: hidden, as before a long dictation's first cancel. */
  cancel?: "hidden" | "pressAgain";
  /** Absent: false, as when stella AI answers normally. */
  cloudWaiting?: boolean;
  /** Absent: not taken, as outside cleanup. */
  skipKey?: "notTaken" | "taken";
};

const HIDDEN: Snapshot = { stage: "hidden", text: "", anchor: "top" };

/** The snapshot as the native side answers it: every field set. */
const answered = (snapshot: Snapshot) => ({
  finishKey: null,
  floating: false,
  paused: false,
  menuOpen: false,
  switchFailure: null,
  activeChoice: null,
  icon: null,
  id: null,
  noSoundDevice: null,
  awaitingSound: false,
  cloudWaiting: false,
  cancel: "hidden",
  skipKey: "notTaken",
  ...snapshot,
});

test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ page }) => {
  expect(await unexpectedTauriCalls(page)).toEqual([]);
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "desktop_report_error",
    ),
  ).toEqual([]);
});

const openPanel = async (
  page: Page,
  scheme: "dark" | "light",
  snapshot: Snapshot,
  language = "en",
) => {
  await page.setViewportSize(PANEL);
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await installTauriIpc(page, {
    windowLabel: "dictation-preview",
    unhandled: "rejectAsUnexpected",
    arg: {
      global: SNAPSHOT_GLOBAL,
      initial: answered(snapshot),
      language,
      inputsGlobal: INPUTS_GLOBAL,
      inputs: INPUTS,
    },
    handlers: (data) => ({
      account_record_use: () => null,
      desktop_report_error: () => null,
      get_desktop_appearance: () => "system",
      get_desktop_language: () => data.language,
      set_desktop_language: () => null,
      dictation_get_microphones: () => {
        const next: unknown = Reflect.get(globalThis, data.inputsGlobal);
        return next ?? data.inputs;
      },
      dictation_preview_menu: () => null,
      dictation_preview_switch: () => null,
      dictation_preview_control: () => null,
      dictation_preview_drag: () => null,
      dictation_preview_regions: () => null,
      dictation_preview_get_snapshot: () => {
        const next: unknown = Reflect.get(globalThis, data.global);
        return next ?? data.initial;
      },
    }),
  });
  await page.goto("/");
};

const answer = async (page: Page, snapshot: Snapshot) => {
  await page.evaluate(
    ({ global, next }) => {
      Reflect.set(globalThis, global, next);
    },
    { global: SNAPSHOT_GLOBAL, next: answered(snapshot) },
  );
  await emitTauriEvent(page, CHANGED_EVENT);
};

/** Waits until the panel hears of changes and has read its snapshot: an empty
 *  shell can mount before it does. */
const listening = async (page: Page) => {
  await expect
    .poll(async () => {
      const calls = await tauriInvocations(page);
      return {
        listening: calls.some(
          ({ command, args }) =>
            command === "plugin:event|listen" &&
            args["event"] === CHANGED_EVENT,
        ),
        read: calls.some(
          ({ command }) => command === "dictation_preview_get_snapshot",
        ),
      };
    })
    .toEqual({ listening: true, read: true });
};

const card = (page: Page) =>
  page.getByRole("region", { name: "What you have said so far" });

/** WCAG contrast of the text against the card it sits on. */
const textContrast = async (page: Page) =>
  await page.evaluate(() => {
    const section = document.querySelector("section");
    const text = section?.querySelector(".dictation-preview-text p");
    if (!(section instanceof HTMLElement) || !(text instanceof HTMLElement)) {
      return 0;
    }
    const channels = (color: string) => {
      const probe = document.createElement("canvas").getContext("2d");
      if (probe === null) {
        return [0, 0, 0, 0];
      }
      probe.fillStyle = color;
      probe.fillRect(0, 0, 1, 1);
      return [...probe.getImageData(0, 0, 1, 1).data];
    };
    const luminance = ([red = 0, green = 0, blue = 0]: number[]) => {
      const linear = (value: number) => {
        const channel = value / 255;
        return channel <= 0.04
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4;
      };
      return (
        0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
      );
    };
    const foreground = luminance(channels(getComputedStyle(text).color));
    const background = luminance(
      channels(getComputedStyle(section).backgroundColor),
    );
    const [lighter, darker] =
      foreground > background
        ? [foreground, background]
        : [background, foreground];
    return (lighter + 0.05) / (darker + 0.05);
  });

for (const scheme of ["light", "dark"] as const) {
  test(`the running transcript grows in the panel and stays readable (${scheme})`, async ({
    page,
  }) => {
    await openPanel(page, scheme, {
      stage: "listening",
      text: "Dear Counsel,",
      anchor: "top",
    });
    await expect(card(page)).toBeVisible();
    await expect(card(page)).toContainText("Listening…");
    await expect(card(page)).toContainText("Dear Counsel,");
    expect(await textContrast(page)).toBeGreaterThanOrEqual(4.5);

    await answer(page, {
      stage: "listening",
      text: "Dear Counsel, thank you for the draft.",
      anchor: "top",
    });
    await expect(card(page)).toContainText("thank you for the draft.");

    await answer(page, {
      stage: "finishing",
      text: "Dear Counsel, thank you for the draft. We agree.",
      anchor: "top",
    });
    await expect(card(page)).toContainText("Finishing…");
    await expect(card(page)).toContainText("We agree.");

    await answer(page, HIDDEN);
    await expect(card(page)).toHaveCount(0);
  });
}

test("the live bubble keeps its wave size when speech ends", async ({
  page,
}) => {
  await openPanel(page, "light", {
    ...HIDDEN,
    text: "Dear Counsel,",
    stage: "listening",
  });
  const wave = page.locator("section canvas");
  await expect(wave).toBeVisible();
  const size = async () =>
    await wave.evaluate(({ clientWidth, clientHeight }) => [
      clientWidth,
      clientHeight,
    ]);
  const listeningSize = await size();
  await answer(page, { ...HIDDEN, text: "Dear Counsel,", stage: "finishing" });
  await expect(card(page)).toContainText("Finishing…");
  expect(await size()).toEqual(listeningSize);
});

for (const language of UI_LOCALES) {
  test(`every status stands on one line beside the waves (${language})`, async ({
    page,
  }) => {
    await openPanel(page, "light", HIDDEN, language);
    await listening(page);
    const status = page.locator("section:has(canvas) p").first();
    for (const stage of Object.keys(STAGE_LABELS).filter(isShownStage)) {
      await answer(page, { anchor: "top", stage, text: "0" });
      await expect(status).toHaveText(messageIn(language, STAGE_LABELS[stage]));
      expect(await bubbleFaults(page), stage).toEqual([]);
    }
  });
}

test("a hands-free dictation says how to finish before any text", async ({
  page,
}) => {
  await openPanel(page, "light", {
    stage: "locked",
    text: "",
    anchor: "top",
    finishKey: "fn",
  });
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText("Listening hands-free…");
  const footer = page.locator('[data-slot="dictation-footer"]');
  await expect(footer).toContainText("fn Finish");
  await expect(footer).toContainText("Esc Cancel");
  await expect(footer.locator("kbd")).toHaveText(["fn", "Esc"]);

  await answer(page, {
    stage: "finishing",
    text: "A memo dictated without holding the key.",
    anchor: "top",
  });
  await expect(card(page)).toContainText("Finishing…");
  await expect(footer).toHaveCount(0);
});

test("the locked footer stays at the bottom and inside the window across empty, long, and crowded states", async ({
  page,
}) => {
  const longText = [
    ...Array.from(
      { length: 12 },
      () => "The parties agree that the term ends on 31 December.",
    ),
    "Last words.",
  ].join(" ");

  const measureFooter = async () =>
    await page.evaluate(() => {
      const section = document.querySelector("section");
      const footer = section?.querySelector<HTMLElement>(
        '[data-slot="dictation-footer"]',
      );
      const textBox = section?.querySelector<HTMLElement>(
        ".dictation-preview-text",
      );
      if (!section || !footer || !textBox) {
        return null;
      }
      const sectionRect = section.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      const textRect = textBox.getBoundingClientRect();
      const pairs = Array.from(
        footer.querySelectorAll<HTMLElement>(":scope > div > span"),
        (span) => {
          const rect = span.getBoundingClientRect();
          const kbd = span.querySelector("kbd")?.getBoundingClientRect();
          return {
            height: rect.height,
            kbdHeight: kbd?.height ?? 0,
            left: rect.left,
            right: rect.right,
          };
        },
      );
      const paragraph = textBox.querySelector("p");
      let lastLineVisible = false;
      if (paragraph?.lastChild) {
        const range = document.createRange();
        range.selectNodeContents(paragraph.lastChild);
        const last = [...range.getClientRects()].at(-1);
        if (last) {
          lastLineVisible =
            last.top >= textRect.top - 1 && last.bottom <= textRect.bottom + 1;
        }
      }
      return {
        sectionBottom: sectionRect.bottom,
        footerTop: footerRect.top,
        footerBottom: footerRect.bottom,
        footerHeight: footerRect.height,
        textBottom: textRect.bottom,
        textHeight: textRect.height,
        overflowing: textBox.dataset["overflowing"],
        lastLineVisible,
        pairs,
      };
    });

  // 1. Empty text
  await openPanel(page, "light", {
    stage: "locked",
    text: "",
    anchor: "top",
    finishKey: "fn",
  });
  await expect(page.locator('[data-slot="dictation-footer"]')).toBeVisible();
  const empty = await measureFooter();
  expect(empty).not.toBeNull();
  expect(empty!.sectionBottom).toBeLessThanOrEqual(PANEL.height);
  expect(empty!.footerBottom).toBeLessThanOrEqual(empty!.sectionBottom);
  expect(empty!.footerTop).toBeGreaterThanOrEqual(empty!.textBottom - 0.5);
  expect(empty!.pairs).toHaveLength(2);
  for (const pair of empty!.pairs) {
    expect(pair.height).toBeLessThanOrEqual(pair.kbdHeight + 2);
  }

  // 2. Long text: text gives way with top fade, footer keeps its height at the bottom
  await answer(page, {
    stage: "locked",
    text: longText,
    anchor: "top",
    finishKey: "fn",
  });
  await expect(page.locator(".dictation-preview-text")).toHaveAttribute(
    "data-overflowing",
    "true",
  );
  const long = await measureFooter();
  expect(long).not.toBeNull();
  expect(long!.sectionBottom).toBeLessThanOrEqual(PANEL.height);
  expect(long!.footerBottom).toBeLessThanOrEqual(long!.sectionBottom);
  expect(long!.footerTop).toBeGreaterThanOrEqual(long!.textBottom - 0.5);
  expect(
    Math.abs(long!.footerHeight - empty!.footerHeight),
  ).toBeLessThanOrEqual(1);
  expect(long!.lastLineVisible).toBe(true);

  // 3. Everything at once: no-sound + waiting + long text + footer
  await answer(page, {
    stage: "locked",
    text: longText,
    anchor: "top",
    finishKey: "fn",
    noSoundDevice: "AirPods Pro 3",
    cloudWaiting: true,
  });
  await expect(card(page)).toContainText("AirPods Pro 3");
  await expect(card(page)).toContainText("Waiting for stella AI…");
  const crowded = await measureFooter();
  expect(crowded).not.toBeNull();
  expect(crowded!.sectionBottom).toBeLessThanOrEqual(PANEL.height);
  expect(crowded!.footerBottom).toBeLessThanOrEqual(crowded!.sectionBottom);
  expect(crowded!.footerTop).toBeGreaterThanOrEqual(crowded!.textBottom - 0.5);
  expect(
    Math.abs(crowded!.footerHeight - empty!.footerHeight),
  ).toBeLessThanOrEqual(1);
  // At least one line of text (~19px) stays visible above the footer.
  expect(crowded!.textHeight).toBeGreaterThanOrEqual(19);
  expect(crowded!.lastLineVisible).toBe(true);
});

for (const language of UI_LOCALES) {
  test(`the waiting line keeps to one line of the card (${language})`, async ({
    page,
  }) => {
    await openPanel(
      page,
      "light",
      { stage: "locked", text: "", anchor: "top", cloudWaiting: true },
      language,
    );
    const waiting = page
      .locator("section")
      .getByText(messageIn(language, "dictation.preview.waiting"), {
        exact: true,
      });
    await expect(waiting).toBeVisible();
    const fit = await waiting.evaluate((line) => {
      const range = document.createRange();
      range.selectNodeContents(line);
      const box = line.closest("section")?.getBoundingClientRect();
      const text = range.getBoundingClientRect();
      const lineHeight = Number.parseFloat(getComputedStyle(line).lineHeight);
      return {
        inside:
          box !== undefined && text.left >= box.left && text.right <= box.right,
        oneLine: line.getBoundingClientRect().height < lineHeight * 1.5,
      };
    });
    expect(fit).toEqual({ inside: true, oneLine: true });
  });
}

test("German with Ctrl+Win keeps each key and label together on one line", async ({
  page,
}) => {
  await openPanel(
    page,
    "light",
    {
      stage: "locked",
      text: "Der Käufer zahlt die Anzahlung innerhalb von zehn Tagen.",
      anchor: "top",
      finishKey: "Ctrl+Win",
    },
    "de",
  );
  const footer = page.locator('[data-slot="dictation-footer"]');
  await expect(footer).toBeVisible();
  await expect(footer.locator("kbd")).toHaveText(["Ctrl+Win", "Esc"]);
  const geometry = await footer.evaluate((el) => {
    const footerRect = el.getBoundingClientRect();
    const pairs = Array.from(
      el.querySelectorAll<HTMLElement>(":scope > div > span"),
      (span) => {
        const rect = span.getBoundingClientRect();
        const kbd = span.querySelector("kbd")?.getBoundingClientRect();
        return {
          height: rect.height,
          kbdHeight: kbd?.height ?? 0,
          top: rect.top,
          bottom: rect.bottom,
          right: rect.right,
        };
      },
    );
    return { footerRight: footerRect.right, pairs };
  });
  expect(geometry.pairs).toHaveLength(2);
  for (const pair of geometry.pairs) {
    expect(pair.height).toBeLessThanOrEqual(pair.kbdHeight + 2);
    expect(pair.right).toBeLessThanOrEqual(geometry.footerRight + 0.5);
  }
  // Both pairs sit on the same row.
  expect(
    Math.abs((geometry.pairs[0]?.top ?? 0) - (geometry.pairs[1]?.top ?? 0)),
  ).toBeLessThanOrEqual(1);
});

test("Arabic RTL orders the footer pairs right-to-left with key before label", async ({
  page,
}) => {
  await openPanel(
    page,
    "light",
    {
      stage: "locked",
      text: "",
      anchor: "top",
      finishKey: "fn",
    },
    "ar",
  );
  const footer = page.locator('[data-slot="dictation-footer"]');
  await expect(footer).toBeVisible();
  await expect(footer).toHaveCSS("direction", "rtl");
  const positions = await footer.evaluate((el) =>
    Array.from(
      el.querySelectorAll<HTMLElement>(":scope > div > span"),
      (span) => {
        const kbd = span.querySelector("kbd")?.getBoundingClientRect();
        const box = span.getBoundingClientRect();
        return {
          boxLeft: box.left,
          boxRight: box.right,
          kbdRight: kbd?.right ?? 0,
        };
      },
    ),
  );
  expect(positions).toHaveLength(2);
  // In RTL, the finish pair sits to the right of the cancel pair, and each keycap sits at the right edge of its pair.
  expect(positions[0]!.boxLeft).toBeGreaterThan(positions[1]!.boxRight);
  expect(
    Math.abs(positions[0]!.boxRight - positions[0]!.kbdRight),
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(positions[1]!.boxRight - positions[1]!.kbdRight),
  ).toBeLessThanOrEqual(1);
});

for (const name of ["⌘", "Ctrl"]) {
  test(`a key named in Arabic words starts on the right (${name})`, async ({
    page,
  }) => {
    const label = `${name} الأيمن`;
    await openPanel(
      page,
      "light",
      { stage: "locked", text: "", anchor: "top", finishKey: label },
      "ar",
    );
    const key = page.locator('[data-slot="dictation-footer"] kbd').first();
    await expect(key).toHaveText(label);
    const { symbol, word } = await key.evaluate((cap, split) => {
      const text = cap.firstChild;
      const left = (start: number, end: number) => {
        const range = document.createRange();
        if (text) {
          range.setStart(text, start);
          range.setEnd(text, end);
        }
        return range.getBoundingClientRect().left;
      };
      return {
        symbol: left(0, split),
        word: left(split + 1, cap.textContent.length),
      };
    }, name.length);
    expect(symbol).toBeGreaterThan(word);
  });
}

for (const stage of ["listening", "finishing"] as const) {
  test(`the waiting line opens the card before the first words (${stage})`, async ({
    page,
  }) => {
    await openPanel(page, "light", {
      stage,
      text: "",
      anchor: "top",
      cloudWaiting: true,
    });
    await expect(card(page)).toContainText("Waiting for stella AI…");
    await answer(page, { stage, text: "", anchor: "top" });
    await expect(card(page)).toHaveCount(0);
  });
}

test("a warning beside a password field does not mention waiting", async ({
  page,
}) => {
  await openPanel(page, "light", {
    stage: "hidden",
    text: "",
    anchor: "top",
    noSoundDevice: "AirPods Pro 3",
    cloudWaiting: true,
  });
  await expect(card(page)).toContainText("AirPods Pro 3");
  await expect(card(page)).not.toContainText("Waiting for stella AI…");
});

test("the floating bar says that stella AI is awaited", async ({ page }) => {
  const waiting = {
    stage: "listening",
    text: "",
    anchor: "top",
    floating: true,
  } as const satisfies Snapshot;
  await openPanel(page, "light", { ...waiting, cloudWaiting: true });
  const speech = page.locator('[data-slot="dictation-speech"]');
  await expect(speech).toHaveText("Waiting for stella AI…");
  await answer(page, waiting);
  await expect(speech).toHaveCount(0);
});

for (const [stage, cloudWaiting] of [
  ["finishing", false],
  ["cleaningUp", false],
  ["cleaningUp", true],
] as const) {
  test(`a long dictation shows whole lines above its status (${stage}, waiting ${String(cloudWaiting)})`, async ({
    page,
  }) => {
    await openPanel(page, "dark", {
      stage,
      cloudWaiting,
      text: `${"The parties agree. ".repeat(30)}By Friday.`,
      anchor: "bottom",
      floating: true,
      skipKey: "taken",
    });
    await expect(page.locator('[data-slot="dictation-status"]')).toBeVisible();
    const words = page.locator(".dictation-preview-text");
    await expect(words).toContainText("By Friday.");
    expect((await words.boundingBox())?.height).toBe(36);
  });
}

for (const language of ["cs", "de", "hu", "lt"] as const) {
  test(`the clean-up status is one quiet line under the words (${language})`, async ({
    page,
  }) => {
    await openPanel(
      page,
      "dark",
      {
        stage: "cleaningUp",
        text: "Ahoj.",
        anchor: "bottom",
        floating: true,
        skipKey: "taken",
      },
      language,
    );
    const status = page.locator('[data-slot="dictation-status"]');
    const words = page.locator(".dictation-preview-text");
    await expect(status.locator("kbd")).toHaveText("Esc");
    const [line, spoken] = [
      await status.boundingBox(),
      await words.boundingBox(),
    ];
    expect(line?.y).toBeGreaterThanOrEqual(
      (spoken?.y ?? 0) + (spoken?.height ?? 0),
    );
    const parts = await status.locator("p").all();
    const [label, hint] = await Promise.all(
      parts.map(async (part) => await part.boundingBox()),
    );
    expect(hint?.x).toBeGreaterThan((label?.x ?? 0) + (label?.width ?? 0));
    expect(await words.evaluate((el) => getComputedStyle(el).color)).not.toBe(
      await status.evaluate((el) => getComputedStyle(el).color),
    );
  });
}

for (const text of ["", "The hearing is on Thursday."]) {
  test(`cleanup says how to skip it ${text === "" ? "without" : "under"} a preview`, async ({
    page,
  }) => {
    await openPanel(page, "light", {
      stage: "cleaningUp",
      text,
      anchor: "top",
      skipKey: "taken",
    });
    await expect(card(page)).toBeVisible();
    await expect(card(page)).toContainText("Cleaning up…");
    await expect(card(page)).toContainText("Esc Skip");
    await expect(card(page)).toContainText(text);

    // Nothing takes Escape any more; cleanup still runs.
    await answer(page, { stage: "cleaningUp", text, anchor: "top" });
    await expect(card(page)).not.toContainText("Skip");
    await expect(card(page)).toContainText("Cleaning up…");

    await answer(page, HIDDEN);
    await expect(card(page)).toHaveCount(0);
  });
}

test("a long dictation's first Escape asks for a second", async ({ page }) => {
  await openPanel(page, "light", {
    stage: "listening",
    text: "",
    anchor: "top",
    cancel: "pressAgain",
  });
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText("Press Esc again to discard");

  await answer(page, {
    stage: "listening",
    text: "The parties agree.",
    anchor: "top",
  });
  await expect(card(page)).toContainText("The parties agree.");
  await expect(card(page)).not.toContainText("Esc again");

  // Beside a password field the ask shows with no stage and no text.
  await answer(page, {
    stage: "hidden",
    text: "",
    anchor: "top",
    cancel: "pressAgain",
  });
  await expect(card(page)).toBeVisible();
  await expect(card(page)).not.toContainText("Listening");
});

test("nothing shows before the first text or for a hidden dictation", async ({
  page,
}) => {
  await openPanel(page, "light", {
    stage: "listening",
    text: "",
    anchor: "top",
  });
  await expect(page.locator("main.dictation-preview-window")).toBeAttached();
  await listening(page);
  await expect(card(page)).toHaveCount(0);

  const text = "The parties agree.";
  await answer(page, { stage: "listening", text, anchor: "top" });
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText(text);

  await answer(page, { stage: "hidden", text: "stale", anchor: "top" });
  await expect(card(page)).toHaveCount(0);
});

test("a long transcript keeps its newest words in view and fades the top", async ({
  page,
}) => {
  const sentence = "The parties agree that the term ends on 31 December.";
  const text = [
    ...Array.from({ length: 12 }, () => sentence),
    "Last words.",
  ].join(" ");
  await openPanel(page, "light", { stage: "listening", text, anchor: "top" });
  await expect(card(page)).toBeVisible();
  const box = page.locator(".dictation-preview-text");
  await expect(box).toHaveAttribute("data-overflowing", "true");
  const geometry = await box.evaluate((element) => {
    const outer = element.getBoundingClientRect();
    const range = document.createRange();
    const paragraph = element.querySelector("p");
    if (paragraph?.lastChild === null || paragraph?.lastChild === undefined) {
      return null;
    }
    range.selectNodeContents(paragraph.lastChild);
    const rects = [...range.getClientRects()];
    const last = rects.at(-1);
    return last === undefined
      ? null
      : {
          bottom: outer.bottom,
          lastBottom: last.bottom,
          lastTop: last.top,
          top: outer.top,
        };
  });
  expect(geometry).not.toBeNull();
  // The last line sits inside the card's text box, at its bottom.
  expect(geometry?.lastTop ?? 0).toBeGreaterThanOrEqual(geometry?.top ?? 1);
  expect(geometry?.lastBottom ?? 1).toBeLessThanOrEqual(
    (geometry?.bottom ?? 0) + 1,
  );
  // The card stays inside the window.
  const cardBox = await card(page).boundingBox();
  expect(cardBox?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect(
    (cardBox?.y ?? 0) + (cardBox?.height ?? PANEL.height + 1),
  ).toBeLessThanOrEqual(PANEL.height);
});

test("under a taskbar icon the card sits on the bottom edge", async ({
  page,
}) => {
  await openPanel(page, "dark", {
    stage: "listening",
    text: "Short note.",
    anchor: "bottom",
  });
  await expect(card(page)).toBeVisible();
  const cardBox = await card(page).boundingBox();
  // Against the bottom edge, inside the window's padding.
  expect(
    PANEL.height - ((cardBox?.y ?? 0) + (cardBox?.height ?? 0)),
  ).toBeLessThanOrEqual(12);
  await expect(page.locator(".dictation-preview-text")).toHaveAttribute(
    "data-overflowing",
    "false",
  );
});

const floating = {
  anchor: "bottom",
  stage: "locked",
  text: "",
  floating: true,
  id: 17,
} as const satisfies Snapshot;

test("the floating bar keeps its place through speech, silence and private fields", async ({
  page,
}) => {
  await openPanel(page, "light", { ...floating, stage: "listening" });
  const bar = page.locator('[data-slot="dictation-capsule"]');
  await expect(bar).toBeVisible();
  expect(await bar.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe(
    "none",
  );
  const rest = await bar.boundingBox();
  await answer(page, {
    ...floating,
    text: "Please send the updated draft to both parties by Friday.",
  });
  const words = page.locator(".dictation-preview-text");
  await expect(words).toBeVisible();
  await expect
    .poll(
      async () =>
        await words.evaluate((box) => {
          const range = document.createRange();
          range.selectNodeContents(box);
          const lines = [...range.getClientRects()].filter(
            (rect) => rect.height < box.clientHeight,
          );
          const widest = Math.max(...lines.map((rect) => rect.width));
          return lines.length === 2 && Math.abs(box.clientWidth - widest) < 1;
        }),
    )
    .toBe(true);
  const handsFree = await bar.boundingBox();
  await answer(page, {
    ...floating,
    text: `${"The parties agree. ".repeat(30)}By Friday.`,
  });
  await expect(words).toContainText("By Friday.");
  expect(await bar.boundingBox()).toEqual(handsFree);
  expect(handsFree?.y).toBe(rest?.y);
  expect(
    await words.evaluate((box) => {
      const range = document.createRange();
      range.selectNodeContents(box);
      const last = [...range.getClientRects()].at(-1);
      const rect = box.getBoundingClientRect();
      return (
        rect.height === 54 &&
        last !== undefined &&
        last.top >= rect.top &&
        last.bottom <= rect.bottom + 1
      );
    }),
  ).toBe(true);
  await answer(page, { ...floating, noSoundDevice: "AirPods Max" });
  await expect(bar).toContainText("AirPods Max");
  expect((await bar.boundingBox())?.y).toBe(rest?.y);
  await expect(bar.locator('[data-slot="dictation-wave"]')).toHaveCount(0);
  await answer(page, {
    ...floating,
    stage: "listening",
    noSoundDevice: "AirPods Max",
  });
  await expect(bar.locator('[data-slot="dictation-wave"]')).toHaveAttribute(
    "data-muted",
    "true",
  );
  await answer(page, {
    ...floating,
    stage: "hidden",
    text: "private",
    cancel: "pressAgain",
  });
  await expect(page.getByText(/Press Esc again/u)).toBeVisible();
  await expect(page.locator('[data-slot="dictation-speech"] kbd')).toHaveText(
    "Esc",
  );
  // The Esc keycap flows inline with "Press", not stacked on its own flex line.
  expect(
    await page.locator('[data-slot="dictation-speech"] p').evaluate((p) => {
      const kbd = p.querySelector("kbd")?.getBoundingClientRect();
      const range = document.createRange();
      if (!kbd || !p.firstChild) {
        return false;
      }
      range.selectNodeContents(p.firstChild);
      const before = range.getBoundingClientRect();
      return kbd.left >= before.right - 1 && Math.abs(kbd.top - before.top) < 8;
    }),
  ).toBe(true);
  await expect(page.getByText("private")).toHaveCount(0);
});

test("floating bar keeps its size and paints dark-surface speech dots on a light desktop", async ({
  page,
}) => {
  await openPanel(page, "light", floating);
  await page.emulateMedia({
    colorScheme: "light",
    reducedMotion: "no-preference",
  });
  const bar = page.locator('[data-slot="dictation-capsule"]');
  const wave = bar.locator('[data-slot="dictation-wave"]');
  await expect(wave).toBeVisible();

  await expect(bar.locator('[data-slot="dictation-grip"]')).toBeVisible();
  const collapsed = await bar.boundingBox();
  expect(collapsed).toEqual({ x: 107, y: 112, width: 166, height: 44 });
  expect(await wave.boundingBox()).toMatchObject({ width: 44, height: 24 });

  await bar.hover();
  await expect(bar.getByRole("button")).toHaveCount(3);
  await expect(wave).toBeHidden();
  expect(await bar.boundingBox()).toEqual(collapsed);
  await page.mouse.move(1, 1);

  await emitTauriEvent(page, "dictation-preview-level", { loudness: -16 });
  await expect
    .poll(
      async () =>
        await wave.evaluate((node) => {
          if (!(node instanceof HTMLCanvasElement)) {
            return { rows: 0, warmPixels: 0 };
          }
          const ctx = node.getContext("2d");
          if (!ctx) {
            return { rows: 0, warmPixels: 0 };
          }
          const { data, width, height } = ctx.getImageData(
            0,
            0,
            node.width,
            node.height,
          );
          let rows = 0;
          let inRow = false;
          let warmPixels = 0;
          for (let y = 0; y < height; y += 1) {
            let rowLit = false;
            for (let x = 0; x < width; x += 1) {
              const offset = (y * width + x) * 4;
              const r = data[offset] ?? 0;
              const g = data[offset + 1] ?? 0;
              const b = data[offset + 2] ?? 0;
              const a = data[offset + 3] ?? 0;
              if (a > 15) {
                rowLit = true;
                if (r > 220 && g > 220 && b > 210) {
                  warmPixels += 1;
                }
              }
            }
            if (rowLit && !inRow) {
              rows += 1;
            }
            inRow = rowLit;
          }
          return { rows, warmPixels };
        }),
    )
    .toEqual({ rows: 7, warmPixels: expect.any(Number) });
  expect(
    await wave.evaluate((node) => {
      if (!(node instanceof HTMLCanvasElement)) {
        return 0;
      }
      const ctx = node.getContext("2d");
      if (!ctx) {
        return 0;
      }
      const { data, width, height } = ctx.getImageData(
        0,
        0,
        node.width,
        node.height,
      );
      let warmPixels = 0;
      for (let i = 0; i < width * height; i += 1) {
        const offset = i * 4;
        if (
          (data[offset + 3] ?? 0) > 15 &&
          (data[offset] ?? 0) > 220 &&
          (data[offset + 1] ?? 0) > 220 &&
          (data[offset + 2] ?? 0) > 210
        ) {
          warmPixels += 1;
        }
      }
      return warmPixels;
    }),
  ).toBeGreaterThan(20);

  await answer(page, { ...floating, paused: true });
  await expect(wave).toHaveAttribute("data-muted", "true");
  expect(await bar.boundingBox()).toEqual(collapsed);
  await expect
    .poll(async () =>
      wave.evaluate((node) => {
        if (!(node instanceof HTMLCanvasElement)) {
          return { rows: 0, centered: false };
        }
        const ctx = node.getContext("2d");
        if (!ctx) {
          return { rows: 0, centered: false };
        }
        const { data, width, height } = ctx.getImageData(
          0,
          0,
          node.width,
          node.height,
        );
        let rows = 0;
        let inRow = false;
        let minY = height;
        let maxY = -1;
        for (let y = 0; y < height; y += 1) {
          let rowLit = false;
          for (let x = 0; x < width; x += 1) {
            if ((data[(y * width + x) * 4 + 3] ?? 0) > 15) {
              rowLit = true;
              minY = Math.min(minY, y);
              maxY = Math.max(maxY, y);
            }
          }
          if (rowLit && !inRow) {
            rows += 1;
          }
          inRow = rowLit;
        }
        return {
          rows,
          centered:
            maxY >= minY &&
            maxY - minY <= 6 &&
            minY > height / 4 &&
            maxY < (height * 3) / 4,
        };
      }),
    )
    .toEqual({ rows: 1, centered: true });
});

test("Finish always shows hands-free and stays put, and a double click sends one discard", async ({
  page,
}) => {
  await openPanel(page, "dark", floating);
  const bar = page.locator('[data-slot="dictation-capsule"]');
  await expect(bar).toBeVisible();
  const button = (action: string) =>
    page.getByRole("button", {
      name: messageIn("en", `dictation.preview.${action}`),
      exact: true,
    });
  await expect(page.getByRole("button")).toHaveCount(1);
  await expect(button("finish")).toBeVisible();
  const finishAt = await button("finish").boundingBox();
  await bar.hover();
  await expect(page.getByRole("button")).toHaveCount(3);
  expect(await button("finish").boundingBox()).toEqual(finishAt);
  await button("pause").hover();
  await expect(
    page.locator('[data-slot="tooltip-popup"][data-open]'),
  ).toHaveText(messageIn("en", "dictation.preview.pause"));
  await button("pause").click();
  await answer(page, { ...floating, paused: true });
  await button("resume").click();
  await answer(page, floating);
  await button("discard").dblclick();
  await answer(page, { ...floating, cancel: "pressAgain" });
  await expect(page.getByText("Press again to discard")).toBeVisible();
  await button("finish").click();
  expect(
    (await tauriInvocations(page))
      .filter(
        ({ command }) =>
          command.startsWith("dictation_preview_") &&
          command !== "dictation_preview_get_snapshot" &&
          command !== "dictation_preview_regions",
      )
      .map(({ command, args }) => ({ command, args })),
  ).toEqual(
    ["pause", "resume", "discard", "finish"].map((action) => ({
      command: "dictation_preview_control",
      args: { id: floating.id, action },
    })),
  );
  expect(
    await page.evaluate(() => document.activeElement === document.body),
  ).toBe(true);
});

const latestRegions = async (page: Page) =>
  (await tauriInvocations(page)).findLast(
    ({ command }) => command === "dictation_preview_regions",
  )?.args;

test("the native hit region stays the bar through hover and a native exit without pointerleave", async ({
  page,
}) => {
  await openPanel(page, "dark", {
    ...floating,
    text: "A noninteractive transcript",
  });
  const bar = page.locator('[data-slot="dictation-capsule"]');
  await expect(bar).toBeVisible();
  const rest = await bar.boundingBox();
  const expectCapsule = async () => {
    const bounds = await bar.boundingBox();
    await expect
      .poll(async () => await latestRegions(page))
      .toEqual({
        id: floating.id,
        dragging: false,
        regions: [{ ...bounds, radius: 22 }],
      });
  };
  await expectCapsule();
  await bar.hover();
  await expect(bar.getByRole("button")).toHaveCount(3);
  expect(await bar.boundingBox()).toEqual(rest);
  await expectCapsule();
  await emitTauriEvent(page, "dictation-preview-pointer-left");
  await expect(bar.getByRole("button")).toHaveCount(1);
  expect(await bar.boundingBox()).toEqual(rest);
  await expectCapsule();
  await page.mouse.move(1, 1);
  await bar.hover();
  await expect(bar.getByRole("button")).toHaveCount(3);
  await expectCapsule();
});

test("dragging the handle reports screen deltas and releases capture in RTL", async ({
  page,
}) => {
  await openPanel(page, "dark", floating, "ar");
  const bar = page.locator('[data-slot="dictation-capsule"]');
  await bar.hover();
  await expect(bar).toHaveCSS("direction", "rtl");
  const grip = await bar.locator('[data-slot="dictation-grip"]').boundingBox();
  if (!grip) {
    throw new TypeError("Expected the drag handle");
  }
  await page.mouse.move(grip.x + 3, grip.y + 3);
  // The listener is in place before the press, which must not outrun it.
  const pressed = await page.evaluateHandle(() => {
    const start = { id: 0, x: 0, y: 0 };
    document.addEventListener(
      "pointerdown",
      ({ pointerId, screenX, screenY }) => {
        Object.assign(start, { id: pointerId, x: screenX, y: screenY });
      },
      { capture: true, once: true },
    );
    return start;
  });
  await page.mouse.down();
  await expect
    .poll(async () => await latestRegions(page))
    .toMatchObject({ dragging: true });
  // WebKit's test driver reports no usable screen position for its moves, so
  // the captured pointer is moved with one of its own.
  await bar.evaluate(
    (element, start) => {
      element.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          isPrimary: true,
          pointerId: start.id,
          screenX: start.x + 12,
          screenY: start.y - 11,
        }),
      );
    },
    await pressed.jsonValue(),
  );
  await page.mouse.up();
  await expect
    .poll(async () => await latestRegions(page))
    .toMatchObject({ dragging: false });
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_preview_drag")
        .map(({ args }) => args),
    )
    .toEqual([
      { id: floating.id, dx: 12, dy: -11, end: false },
      { id: floating.id, dx: 0, dy: 0, end: true },
    ]);
});

const silentHold = {
  ...floating,
  stage: "listening",
  activeChoice: INPUTS.chosen,
  noSoundDevice: "AirPods Pro 3",
} as const satisfies Snapshot;

const microphoneActions = async (page: Page) =>
  (await tauriInvocations(page))
    .filter(
      ({ command }) =>
        command === "dictation_preview_menu" ||
        command === "dictation_preview_switch",
    )
    .map(({ command, args }) => ({ command, args }));

test("a held warning accepts microphone clicks and returns to click-through after recovery", async ({
  page,
}) => {
  await openPanel(page, "light", silentHold);
  const bar = page.locator('[data-slot="dictation-capsule"]');
  await expect(bar).toHaveCSS("pointer-events", "auto");
  const trigger = bar.getByRole("button", { name: /AirPods Pro 3/u });
  await trigger.click();
  const open = {
    command: "dictation_preview_menu",
    args: { id: silentHold.id, open: true },
  };
  await expect.poll(async () => await microphoneActions(page)).toEqual([open]);
  await page.setViewportSize({ ...PANEL, height: 280 });
  await answer(page, { ...silentHold, menuOpen: true });
  const menu = page.locator('[data-slot="microphone-menu"]');
  await expect(menu.getByRole("button", { pressed: true })).toContainText(
    "AirPods Pro 3",
  );
  const system = menu.getByRole("button", {
    name: /System default.*Built-in Microphone/u,
  });
  await system.click();
  expect(
    await page.evaluate(() => document.activeElement === document.body),
  ).toBe(true);
  await expect
    .poll(async () => await microphoneActions(page))
    .toEqual([
      open,
      {
        command: "dictation_preview_switch",
        args: { id: silentHold.id, deviceId: null },
      },
    ]);
  await answer(page, { ...silentHold, switchFailure: "lidClosed" });
  await expect(menu).toHaveCount(0);
  await expect(page.locator('[data-slot="dictation-speech"]')).toContainText(
    /The built-in microphone hears nothing while the lid is closed\./u,
  );
  await expect(bar).not.toContainText(/Couldn’t switch/u);
  await answer(page, { ...silentHold, switchFailure: "microphone" });
  await expect(bar).toContainText(/Couldn’t switch/u);
  await trigger.click();
  await answer(page, { ...silentHold, menuOpen: true });
  const usb = {
    id: "usb:desk",
    name: "Conference Room USB Audio Interface with Beamforming Microphone Array",
    bluetooth: false,
  };
  await page.evaluate(
    ({ global, inputs }) => {
      Reflect.set(globalThis, global, inputs);
    },
    {
      global: INPUTS_GLOBAL,
      inputs: {
        ...INPUTS,
        chosen: null,
        defaultName: usb.name,
        devices: [
          ...INPUTS.devices.filter(({ id }) => id === INPUTS.chosen),
          usb,
        ],
      },
    },
  );
  const connected = menu.getByRole("button", { name: usb.name, exact: true });
  await expect(connected).toBeVisible();
  await expect(menu.getByRole("button", { pressed: true })).toContainText(
    "AirPods Pro 3",
  );
  await expect(menu.getByText("Built-in Microphone")).toHaveCount(0);
  await connected.hover();
  await expect(
    page.locator('[data-slot="tooltip-popup"][data-open]'),
  ).toHaveText(usb.name);
  await connected.click();
  await expect
    .poll(async () => await microphoneActions(page))
    .toEqual([
      open,
      {
        command: "dictation_preview_switch",
        args: { id: silentHold.id, deviceId: null },
      },
      open,
      {
        command: "dictation_preview_switch",
        args: { id: silentHold.id, deviceId: usb.id },
      },
    ]);
  await answer(page, { ...floating, stage: "listening" });
  await expect(menu).toHaveCount(0);
  await expect(bar).toHaveCSS("pointer-events", "none");
  await expect(bar.getByRole("button")).toHaveCount(0);
  expect(
    await page.evaluate(() => document.activeElement === document.body),
  ).toBe(true);
});

test("pressing outside the RTL microphone menu closes it without changing the input", async ({
  page,
}) => {
  await openPanel(page, "dark", { ...silentHold, menuOpen: true }, "ar");
  await page.setViewportSize({ ...PANEL, height: 280 });
  const menu = page.locator('[data-slot="microphone-menu"]');
  await expect(menu).toHaveCSS("direction", "rtl");
  await expect(menu.getByRole("button")).toHaveCount(INPUTS.devices.length + 1);
  const bar = page.locator('[data-slot="dictation-capsule"]');
  const capsule = { ...(await bar.boundingBox()), radius: 22 };
  const dropdown = { ...(await menu.boundingBox()), radius: 16 };
  await expect
    .poll(async () => await latestRegions(page))
    .toEqual({
      id: silentHold.id,
      dragging: false,
      regions: [capsule, dropdown],
    });
  await page.mouse.click(1, 1);
  await expect
    .poll(async () => await microphoneActions(page))
    .toEqual([
      {
        command: "dictation_preview_menu",
        args: { id: silentHold.id, open: false },
      },
    ]);
  await answer(page, silentHold);
  await expect(menu).toHaveCount(0);
  await expect
    .poll(async () => await latestRegions(page))
    .toMatchObject({
      regions: [capsule],
    });
  await answer(page, { ...silentHold, menuOpen: true });
  await expect(menu).toBeVisible();
  await answer(page, HIDDEN);
  await expect(menu).toHaveCount(0);
});

test("stays empty and quiet while mounted idle ahead of a dictation", async ({
  page,
}) => {
  for (const idle of [HIDDEN, { ...HIDDEN, floating: true }]) {
    await openPanel(page, "dark", idle);
    const main = page.locator("main.dictation-preview-window");
    await expect(main).toBeAttached();
    await expect(main).toHaveText("");
    await expect(page.locator('[data-slot="dictation-capsule"]')).toHaveCount(
      0,
    );
    await expect(page.locator('[data-slot="dictation-speech"]')).toHaveCount(0);
    await expect(page.getByRole("button")).toHaveCount(0);
    await expect(page.locator("[aria-live]")).toHaveText("");

    const snapshotCount = async () =>
      (await tauriInvocations(page)).filter(
        ({ command }) => command === "dictation_preview_get_snapshot",
      ).length;
    // One read when the panel mounts, one when its listener is live. An idle
    // panel looks the same before them, so nothing above waits for either.
    const initialSnapshots = 2;
    await expect.poll(snapshotCount).toBe(initialSnapshots);
    await page.evaluate(
      async () =>
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
    );
    expect(await snapshotCount()).toBe(initialSnapshots);
    const commands = (await tauriInvocations(page)).map(
      ({ command }) => command,
    );
    expect(commands).not.toContain("dictation_preview_regions");
    expect(commands).not.toContain("dictation_get_microphones");
    expect(commands).not.toContain("dictation_preview_control");
  }
});

const SHORT_DEVICE = "AirPods Pro 3";
const LONG_DEVICE =
  "Conference Room USB Audio Interface with Beamforming Microphone Array";
const WARNING_CASES: readonly {
  noSoundDevice: string;
  finishKey?: string;
  switchFailure?: "microphone";
  expectKeycap: boolean;
}[] = [
  { noSoundDevice: SHORT_DEVICE, expectKeycap: false },
  { noSoundDevice: LONG_DEVICE, expectKeycap: false },
  { noSoundDevice: LONG_DEVICE, finishKey: "fn", expectKeycap: true },
  {
    noSoundDevice: LONG_DEVICE,
    finishKey: "fn",
    switchFailure: "microphone",
    expectKeycap: true,
  },
  {
    noSoundDevice: LONG_DEVICE,
    finishKey: "Strg+Alt+Leertaste",
    expectKeycap: false,
  },
  {
    noSoundDevice: LONG_DEVICE,
    finishKey: "Ctrl+Alt+Szóköz",
    switchFailure: "microphone",
    expectKeycap: false,
  },
  {
    noSoundDevice: LONG_DEVICE,
    finishKey: "Jobb oldali Ctrl",
    expectKeycap: false,
  },
];

for (const language of [
  "ar",
  "cs",
  "de",
  "en",
  "fr",
  "hu",
  "lt",
  "pl",
  "sk",
] as const) {
  for (const [
    index,
    { noSoundDevice, finishKey, switchFailure, expectKeycap },
  ] of WARNING_CASES.entries()) {
    test(`the no-sound sentence stays clear of locked controls at 380 px (${language}, ${index + 1}: ${finishKey ?? "no key"}${switchFailure ? ", failed switch" : ""})`, async ({
      page,
    }) => {
      const lockedSilent = {
        ...silentHold,
        stage: "locked",
        noSoundDevice,
        ...(finishKey !== undefined ? { finishKey } : {}),
        ...(switchFailure !== undefined ? { switchFailure } : {}),
      } as const satisfies Snapshot;
      await openPanel(page, "dark", lockedSilent, language);
      const bar = page.locator('[data-slot="dictation-capsule"]');
      const noSound = bar.locator('[data-slot="dictation-no-sound"]');
      const trigger = bar.locator("[data-microphone-trigger]:visible");
      const buttons = bar.locator('[data-slot="dictation-buttons"]');
      await expect(noSound).toBeVisible();
      await expect(buttons).toBeHidden();
      await expect(
        bar.locator('[data-slot="dictation-finish-key"]'),
      ).toHaveCount(expectKeycap ? 1 : 0);

      const measure = async () =>
        await bar.evaluate((capsule) => {
          const sentence = capsule.querySelector<HTMLElement>(
            '[data-slot="dictation-no-sound"]',
          );
          const chooser = [
            ...capsule.querySelectorAll<HTMLElement>(
              "[data-microphone-trigger]",
            ),
          ].find((node) => getComputedStyle(node).visibility === "visible");
          const chevron = chooser?.querySelector("svg");
          const controls = capsule.querySelector<HTMLElement>(
            '[data-slot="dictation-buttons"]',
          );
          if (!sentence || !chooser) {
            return null;
          }
          const sentenceRect = sentence.getBoundingClientRect();
          let contentRight = sentenceRect.left;
          let surroundingTextWidth = 0;
          for (const child of sentence.childNodes) {
            if (child instanceof HTMLElement) {
              contentRight = Math.max(
                contentRight,
                child.getBoundingClientRect().right,
              );
            } else if (
              child.nodeType === Node.TEXT_NODE &&
              child.textContent?.trim()
            ) {
              const range = document.createRange();
              range.selectNodeContents(child);
              const rect = range.getBoundingClientRect();
              surroundingTextWidth += rect.width;
              contentRight = Math.max(contentRight, rect.right);
            }
          }
          const chooserRect = chooser.getBoundingClientRect();
          return {
            capsuleRight: capsule.getBoundingClientRect().right,
            sentenceRight: sentenceRect.right,
            contentRight,
            surroundingTextWidth,
            textContent: sentence.textContent,
            chooserRight: chooserRect.right,
            chooserWidth: chooserRect.width,
            chevronRight: chevron?.getBoundingClientRect().right ?? 0,
            controlsLeft: controls?.getBoundingClientRect().left ?? 0,
            controlsRight: controls?.getBoundingClientRect().right ?? 0,
            finishLeft:
              capsule
                .querySelector('[data-action="finish"]')
                ?.getBoundingClientRect().left ?? 0,
            finishRight:
              capsule
                .querySelector('[data-action="finish"]')
                ?.getBoundingClientRect().right ?? 0,
            keyLeft:
              capsule
                .querySelector('[data-slot="dictation-finish-key"]')
                ?.getBoundingClientRect().left ?? null,
            keyRight:
              capsule
                .querySelector('[data-slot="dictation-finish-key"]')
                ?.getBoundingClientRect().right ?? null,
            capsuleLeft: capsule.getBoundingClientRect().left,
          };
        });

      const rest = await measure();
      expect(rest).not.toBeNull();
      expect(rest!.capsuleRight).toBeLessThanOrEqual(PANEL.width + 0.5);
      expect(rest!.contentRight).toBeLessThanOrEqual(rest!.sentenceRight + 0.5);
      expect(rest!.surroundingTextWidth).toBeGreaterThan(20);
      expect(rest!.chooserWidth).toBeGreaterThanOrEqual(48);
      expect(rest!.chevronRight).toBeLessThanOrEqual(rest!.sentenceRight + 0.5);

      const name = await trigger.boundingBox();
      await bar.hover();
      await expect(buttons).toBeVisible();
      // Whoever goes for the middle of the name still reaches it.
      const reached = await page.evaluate(
        ([x, y]) =>
          document
            .elementFromPoint(x, y)
            ?.closest("[data-microphone-trigger]") instanceof HTMLElement,
        [
          (name?.x ?? 0) + (name?.width ?? 0) / 2,
          (name?.y ?? 0) + (name?.height ?? 0) / 2,
        ] as const,
      );
      expect(reached).toBe(true);

      const hovered = await measure();
      expect(hovered).not.toBeNull();
      expect(hovered!.chooserWidth).toBeGreaterThanOrEqual(48);
      if (language === "ar") {
        const rightEdge = hovered!.keyRight ?? hovered!.finishRight;
        expect(hovered!.controlsLeft).toBeGreaterThanOrEqual(rightEdge - 0.5);
      } else {
        const leftEdge = hovered!.keyLeft ?? hovered!.finishLeft;
        expect(hovered!.controlsRight).toBeLessThanOrEqual(leftEdge + 0.5);
      }
      // Hovering moves neither the bar nor Finish.
      for (const edge of [
        "capsuleLeft",
        "capsuleRight",
        "finishLeft",
      ] as const) {
        expect(hovered![edge]).toBe(rest![edge]);
      }

      await trigger.click();
      await expect
        .poll(async () => await microphoneActions(page))
        .toEqual([
          {
            command: "dictation_preview_menu",
            args: { id: lockedSilent.id, open: true },
          },
        ]);

      await answer(page, { ...lockedSilent, menuOpen: true });
      await expect(page.locator("#microphone-menu")).toBeVisible();
      await expect(bar.locator('[data-action="finish"]')).toBeVisible();
      expect((await measure())?.finishLeft).toBe(rest!.finishLeft);
    });
  }
}

test("hands-free bar keeps the finish keycap directly before Finish from the first moment", async ({
  page,
}) => {
  await openPanel(page, "dark", { ...floating, finishKey: "fn" });
  const bar = page.locator('[data-slot="dictation-capsule"]');
  const key = bar.locator('[data-slot="dictation-finish-key"] kbd');
  const finish = bar.locator('[data-action="finish"]');

  await expect(key).toHaveText("fn");
  await expect(page.locator('[data-slot="dictation-speech"]')).toHaveCount(0);

  const atStart = {
    bar: await bar.boundingBox(),
    finish: await finish.boundingBox(),
    key: await key.boundingBox(),
  };
  expect(atStart.key!.x + atStart.key!.width).toBeLessThanOrEqual(
    atStart.finish!.x + 0.5,
  );

  // Hovering reveals pause and discard while keeping the keycap visible and Finish put.
  await bar.hover();
  await expect(bar.locator('[data-slot="dictation-buttons"]')).toBeVisible();
  await expect(key).toBeVisible();
  expect(await finish.boundingBox()).toEqual(atStart.finish);
  expect(await bar.boundingBox()).toEqual(atStart.bar);
  await page.mouse.move(1, 1);

  // Adding text keeps the bar geometry and finish keycap unchanged.
  await answer(page, {
    ...floating,
    finishKey: "fn",
    text: "Please send the updated draft.",
  });
  await expect(page.locator('[data-slot="dictation-speech"]')).toBeVisible();
  expect(await finish.boundingBox()).toEqual(atStart.finish);
  expect(await key.boundingBox()).toEqual(atStart.key);

  // A multi-key shortcut grows the bar, stays on one line, and keeps Finish at the right end.
  await answer(page, {
    ...floating,
    finishKey: "⌃ ⌥ Space",
    text: "Please send the updated draft.",
  });
  await expect(key).toHaveText("⌃ ⌥ Space");
  const longStart = {
    bar: await bar.boundingBox(),
    finish: await finish.boundingBox(),
    key: await key.boundingBox(),
  };
  expect(longStart.bar!.width).toBeGreaterThan(atStart.bar!.width);
  expect(longStart.bar!.x + longStart.bar!.width).toBeLessThanOrEqual(
    PANEL.width,
  );
  expect(longStart.key!.height).toBeLessThanOrEqual(26);
  expect(longStart.key!.x + longStart.key!.width).toBeLessThanOrEqual(
    longStart.finish!.x + 0.5,
  );
  await bar.hover();
  expect(await finish.boundingBox()).toEqual(longStart.finish);
  await page.mouse.move(1, 1);

  // Held dictation shows no finish keycap in the bar.
  await answer(page, { ...floating, stage: "listening", finishKey: "fn" });
  await expect(bar.locator('[data-slot="dictation-finish-key"]')).toHaveCount(
    0,
  );
  await expect(finish).toHaveCount(0);

  // Clean-up keeps Esc Skip in the card and shows no finish keycap in the bar.
  await answer(page, {
    ...floating,
    stage: "cleaningUp",
    text: "Please send the updated draft.",
    skipKey: "taken",
  });
  await expect(bar.locator('[data-slot="dictation-finish-key"]')).toHaveCount(
    0,
  );
  await expect(finish).toHaveCount(0);
  await expect(page.locator('[data-slot="dictation-status"] kbd')).toHaveText(
    "Esc",
  );
});

test("hands-free finish keycap sits before Finish in Arabic RTL", async ({
  page,
}) => {
  await openPanel(
    page,
    "dark",
    {
      ...floating,
      finishKey: "⌘ الأيمن",
      text: "Ahoj.",
    },
    "ar",
  );
  const bar = page.locator('[data-slot="dictation-capsule"]');
  const key = bar.locator('[data-slot="dictation-finish-key"] kbd');
  const finish = bar.locator('[data-action="finish"]');
  await expect(bar).toHaveCSS("direction", "rtl");
  await expect(key).toHaveText("⌘ الأيمن");
  const keyBox = await key.boundingBox();
  const finishBox = await finish.boundingBox();
  // In RTL, the keycap sits to the right of Finish (directly before it in reading order).
  expect(keyBox!.x).toBeGreaterThanOrEqual(
    finishBox!.x + finishBox!.width - 0.5,
  );
});

test("longest finish keycaps fit at 380 px with pause and discard on hover, and return after a warning clears", async ({
  page,
}) => {
  for (const finishKey of ["Strg+Alt+Leertaste", "Ctrl+Alt+Medzerník"]) {
    await openPanel(page, "dark", {
      ...floating,
      finishKey,
      noSoundDevice: "AirPods Pro 3",
    });
    const bar = page.locator('[data-slot="dictation-capsule"]');
    const key = bar.locator('[data-slot="dictation-finish-key"] kbd');
    const finish = bar.locator('[data-action="finish"]');
    // Hidden while the microphone warning shows.
    await expect(bar.locator('[data-slot="dictation-no-sound"]')).toBeVisible();
    await listening(page);
    await expect(key).toHaveCount(0);

    // Reappears once the warning is gone, with pause and discard clear at 380 px.
    await answer(page, { ...floating, finishKey });
    await expect(key).toHaveText(finishKey);
    const restBar = await bar.boundingBox();
    const restFinish = await finish.boundingBox();
    expect(restBar!.x + restBar!.width).toBeLessThanOrEqual(PANEL.width + 0.5);

    await bar.hover();
    const pause = bar.locator('[data-action="pause"]');
    const discard = bar.locator('[data-action="discard"]');
    await expect(pause).toBeVisible();
    await expect(discard).toBeVisible();
    const [pauseBox, discardBox, keyBox, hoverFinish, hoverBar] =
      await Promise.all([
        pause.boundingBox(),
        discard.boundingBox(),
        key.boundingBox(),
        finish.boundingBox(),
        bar.boundingBox(),
      ]);
    expect(hoverBar).toEqual(restBar);
    expect(hoverFinish).toEqual(restFinish);
    expect(pauseBox!.x + pauseBox!.width).toBeLessThanOrEqual(
      discardBox!.x + 0.5,
    );
    expect(discardBox!.x + discardBox!.width).toBeLessThanOrEqual(
      keyBox!.x + 0.5,
    );
    expect(keyBox!.x + keyBox!.width).toBeLessThanOrEqual(hoverFinish!.x + 0.5);
    await page.mouse.move(1, 1);
  }
});

/** Counts distinct vertical pixel bands with non-transparent ink in a canvas. */
const paintedCanvasBands = async (page: Page, selector: string) =>
  await page.evaluate((sel) => {
    const canvas = document.querySelector<HTMLCanvasElement>(sel);
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      return 0;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return 0;
    }
    const { data, width, height } = ctx.getImageData(
      0,
      0,
      canvas.width,
      canvas.height,
    );
    let bands = 0;
    let inBand = false;
    for (let y = 0; y < height; y++) {
      let rowHasInk = false;
      for (let x = 0; x < width; x++) {
        if ((data[(y * width + x) * 4 + 3] ?? 0) > 0) {
          rowHasInk = true;
          break;
        }
      }
      if (rowHasInk && !inBand) {
        bands++;
        inBand = true;
      } else if (!rowHasInk) {
        inBand = false;
      }
    }
    return bands;
  }, selector);

test("floating bar shows calm single row without listening text until first real sound", async ({
  page,
}) => {
  await openPanel(page, "light", {
    floating: true,
    id: 41,
    stage: "locked",
    finishKey: "fn",
    awaitingSound: true,
    text: "",
    anchor: "top",
  });
  const capsule = page.locator('[data-slot="dictation-capsule"]');
  const wave = page.locator('canvas[data-slot="dictation-wave"]');
  const key = capsule.locator('[data-slot="dictation-finish-key"] kbd');
  await expect(capsule).toBeVisible();
  await expect(key).toHaveText("fn");
  await expect(wave).toHaveAttribute("data-muted", "true");
  await expect(capsule.locator(".sr-only")).toHaveCount(0);
  await expect
    .poll(
      async () =>
        await paintedCanvasBands(page, 'canvas[data-slot="dictation-wave"]'),
    )
    .toBe(1);

  await answer(page, {
    floating: true,
    id: 41,
    stage: "locked",
    finishKey: "fn",
    awaitingSound: false,
    text: "",
    anchor: "top",
  });
  await emitTauriEvent(page, "dictation-preview-level", { loudness: -18 });
  await expect(key).toHaveText("fn");
  await expect(wave).toHaveAttribute("data-muted", "false");
  await expect(capsule.locator(".sr-only")).toHaveText("Listening hands-free…");
  await expect
    .poll(
      async () =>
        await paintedCanvasBands(page, 'canvas[data-slot="dictation-wave"]'),
    )
    .toBeGreaterThan(1);
});

test("status-icon card shows calm single row without listening text until first real sound", async ({
  page,
}) => {
  await openPanel(page, "light", {
    floating: false,
    id: 42,
    stage: "locked",
    awaitingSound: true,
    finishKey: "fn",
    text: "",
    anchor: "top",
  });
  const bubble = card(page);
  const canvas = page.locator("section canvas");
  await expect(bubble).toBeVisible();
  await expect(canvas).toHaveAttribute("data-muted", "true");
  await expect(bubble).not.toContainText("Listening");
  await expect
    .poll(async () => await paintedCanvasBands(page, "section canvas"))
    .toBe(1);

  await answer(page, {
    floating: false,
    id: 42,
    stage: "locked",
    awaitingSound: false,
    finishKey: "fn",
    text: "",
    anchor: "top",
  });
  await emitTauriEvent(page, "dictation-preview-level", { loudness: -18 });
  await expect(canvas).toHaveAttribute("data-muted", "false");
  await expect(bubble).toContainText("Listening hands-free…");
  await expect
    .poll(async () => await paintedCanvasBands(page, "section canvas"))
    .toBeGreaterThan(1);
});

const LONG_TRANSCRIPT = Array.from(
  { length: 14 },
  (_, index) =>
    `Paragraph ${index + 1}: The parties agree to deliver the signed contract before Friday.`,
).join(" ");

const measureScrollbarVisuals = async (
  page: Page,
  cardSelector: string,
): Promise<{
  trackHeight: number;
  boxHeight: number;
  trackWidth: number;
  trackAlpha: number;
  thumbHeight: number;
  thumbBottom: number;
  trackBottom: number;
  contrast: number;
}> =>
  await page.evaluate((selector) => {
    const parseRgba = (color: string): [number, number, number, number] => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return [0, 0, 0, 0];
      }
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const composite = (
      fg: [number, number, number, number],
      bg: [number, number, number, number],
    ): [number, number, number] => [
      fg[0] * fg[3] + bg[0] * (1 - fg[3]),
      fg[1] * fg[3] + bg[1] * (1 - fg[3]),
      fg[2] * fg[3] + bg[2] * (1 - fg[3]),
    ];
    const luminance = ([r, g, b]: [number, number, number]) => {
      const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const box = document.querySelector(".dictation-preview-text");
    const track = document.querySelector(
      '.dictation-preview-text [data-slot="scroll-area-scrollbar"]',
    );
    const thumb = document.querySelector(
      '.dictation-preview-text [data-slot="scroll-area-thumb"]',
    );
    const surface = document.querySelector(selector);
    if (!box || !track || !thumb || !surface) {
      throw new Error("scrollbar elements not found");
    }
    const boxRect = box.getBoundingClientRect();
    const trackRect = track.getBoundingClientRect();
    const thumbRect = thumb.getBoundingClientRect();
    const bgRgba = parseRgba(getComputedStyle(surface).backgroundColor);
    const trackRgba = parseRgba(getComputedStyle(track).backgroundColor);
    const thumbRgba = parseRgba(getComputedStyle(thumb).backgroundColor);
    const trackComposite = composite(trackRgba, bgRgba);
    const thumbComposite = composite(thumbRgba, [...trackComposite, 1]);
    const l1 = Math.max(
      luminance(thumbComposite),
      luminance([bgRgba[0], bgRgba[1], bgRgba[2]]),
    );
    const l2 = Math.min(
      luminance(thumbComposite),
      luminance([bgRgba[0], bgRgba[1], bgRgba[2]]),
    );
    return {
      trackHeight: trackRect.height,
      boxHeight: boxRect.height,
      trackWidth: trackRect.width,
      trackAlpha: trackRgba[3],
      thumbHeight: thumbRect.height,
      thumbBottom: thumbRect.bottom,
      trackBottom: trackRect.bottom,
      contrast: (l1 + 0.05) / (l2 + 0.05),
    };
  }, cardSelector);

/** Where a viewport rests. A wheel scroll can glide on for some frames, so a
 *  position read while it still moves is not where it stops. */
const restingScrollTop = async (viewport: Locator): Promise<number> =>
  await viewport.evaluate(
    async (el) =>
      await new Promise<number>((resolve) => {
        const STILL_FRAMES = 15;
        let last = el.scrollTop;
        let still = 0;
        const check = () => {
          still = el.scrollTop === last ? still + 1 : 0;
          last = el.scrollTop;
          if (still >= STILL_FRAMES) {
            resolve(last);
          } else {
            requestAnimationFrame(check);
          }
        };
        requestAnimationFrame(check);
      }),
  );

test("floating preview shows always-visible scrollbar only on overflow, auto-follows, and stays put when scrolled up", async ({
  page,
}) => {
  // Short text: no scrollbar, no speech region in listening.
  await openPanel(page, "dark", {
    ...floating,
    stage: "listening",
    text: "Short dictated line.",
  });
  const box = page.locator(".dictation-preview-text");
  const scrollbar = box.locator('[data-slot="scroll-area-scrollbar"]');
  const viewport = box.locator('[data-slot="scroll-area-viewport"]');
  await expect(box).toHaveAttribute("data-overflowing", "false");
  await expect(scrollbar).toHaveCount(0);
  expect(await latestRegions(page)).toBeUndefined();

  // Long text: scrollbar is visible without hovering, auto-follows bottom,
  // shows whole lines, and reports only the speech card region.
  await answer(page, {
    ...floating,
    stage: "listening",
    text: `${LONG_TRANSCRIPT} Newest words.`,
  });
  await expect(box).toHaveAttribute("data-overflowing", "true");
  await expect(scrollbar).toBeVisible();
  expect(
    await scrollbar.evaluate((el) => Number(getComputedStyle(el).opacity)),
  ).toBe(1);
  const thumb = box.locator('[data-slot="scroll-area-thumb"]');
  await expect(thumb).toBeVisible();
  await expect
    .poll(async () => {
      const next = await measureScrollbarVisuals(
        page,
        '[data-slot="dictation-speech"]',
      );
      return next.thumbBottom - next.trackBottom;
    })
    .toBeLessThanOrEqual(1);
  const visuals = await measureScrollbarVisuals(
    page,
    '[data-slot="dictation-speech"]',
  );
  expect(visuals.trackWidth).toBe(6);
  expect(Math.abs(visuals.trackHeight - visuals.boxHeight)).toBeLessThanOrEqual(
    1,
  );
  expect(visuals.trackAlpha).toBeGreaterThan(0.05);
  expect(visuals.thumbHeight).toBeGreaterThanOrEqual(18);
  expect(visuals.contrast).toBeGreaterThanOrEqual(3);

  // Auto-followed to bottom and shows whole lines (viewport height = 54 = 3 * 18).
  const initialScroll = await viewport.evaluate((el) => ({
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
    scrollTop: el.scrollTop,
  }));
  expect(initialScroll.clientHeight).toBe(54);
  expect(initialScroll.scrollHeight).toBeGreaterThan(
    initialScroll.clientHeight,
  );
  expect(
    initialScroll.scrollHeight -
      initialScroll.scrollTop -
      initialScroll.clientHeight,
  ).toBeLessThanOrEqual(2);

  // Speech card region is reported even in listening (without capsule).
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : 0;
    })
    .toBe(1);

  // Scroll up via wheel: stays put even when more dictated text arrives.
  const boxRect = await box.boundingBox();
  expect(boxRect).not.toBeNull();
  await page.mouse.move(
    (boxRect?.x ?? 0) + (boxRect?.width ?? 0) / 2,
    (boxRect?.y ?? 0) + (boxRect?.height ?? 0) / 2,
  );
  await page.mouse.wheel(0, -160);
  await expect
    .poll(async () => await viewport.evaluate((el) => el.scrollTop))
    .toBeLessThan(initialScroll.scrollTop - 20);
  const scrolledUpTop = await restingScrollTop(viewport);

  await answer(page, {
    ...floating,
    stage: "listening",
    text: `${LONG_TRANSCRIPT} Newest words. Even newer sentence appended at the end.`,
  });
  await expect(box).toContainText("Even newer sentence");
  expect(await restingScrollTop(viewport)).toBe(scrolledUpTop);

  // Scroll back to bottom: auto-follow resumes.
  await viewport.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(
      async () =>
        await viewport.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        ),
    )
    .toBeLessThanOrEqual(2);
  await answer(page, {
    ...floating,
    stage: "listening",
    text: `${LONG_TRANSCRIPT} Newest words. Even newer sentence appended at the end. Final tail words.`,
  });
  await expect(box).toContainText("Final tail words.");
  await expect
    .poll(
      async () =>
        await viewport.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        ),
    )
    .toBeLessThanOrEqual(2);

  // Dragging the thumb scrolls without taking focus.
  const thumbRect = await thumb.boundingBox();
  expect(thumbRect).not.toBeNull();
  await page.mouse.move(
    (thumbRect?.x ?? 0) + (thumbRect?.width ?? 0) / 2,
    (thumbRect?.y ?? 0) + (thumbRect?.height ?? 0) / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    (thumbRect?.x ?? 0) + (thumbRect?.width ?? 0) / 2,
    (boxRect?.y ?? 0) + 4,
    { steps: 4 },
  );
  await page.mouse.up();
  await expect
    .poll(async () => await viewport.evaluate((el) => el.scrollTop))
    .toBeLessThan(initialScroll.scrollTop - 20);
  expect(
    await page.evaluate(() => document.activeElement === document.body),
  ).toBe(true);
});

for (const [stage, cloudWaiting] of [
  ["finishing", false],
  ["cleaningUp", false],
  ["cleaningUp", true],
] as const) {
  test(`floating card with status line scrolls when overflowing (${stage}, waiting ${String(cloudWaiting)})`, async ({
    page,
  }) => {
    await openPanel(page, "dark", {
      ...floating,
      stage,
      cloudWaiting,
      skipKey: "taken",
      text: LONG_TRANSCRIPT,
    });
    const box = page.locator(".dictation-preview-text");
    const scrollbar = box.locator('[data-slot="scroll-area-scrollbar"]');
    const viewport = box.locator('[data-slot="scroll-area-viewport"]');
    await expect(box).toHaveAttribute("data-overflowing", "true");
    await expect(scrollbar).toBeVisible();
    expect((await box.boundingBox())?.height).toBe(36);
    const before = await viewport.evaluate((el) => el.scrollTop);
    expect(before).toBeGreaterThan(0);
    const rect = await box.boundingBox();
    await page.mouse.move(
      (rect?.x ?? 0) + (rect?.width ?? 0) / 2,
      (rect?.y ?? 0) + (rect?.height ?? 0) / 2,
    );
    await page.mouse.wheel(0, -120);
    await expect
      .poll(async () => await viewport.evaluate((el) => el.scrollTop))
      .toBeLessThan(before);
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`status-icon card scrolls when overflowing and hides scrollbar when short (${theme})`, async ({
    page,
  }) => {
    await openPanel(page, theme, {
      id: 51,
      floating: false,
      stage: "listening",
      anchor: "top",
      text: "Short card note.",
    });
    const box = page.locator(".dictation-preview-text");
    const scrollbar = box.locator('[data-slot="scroll-area-scrollbar"]');
    const viewport = box.locator('[data-slot="scroll-area-viewport"]');
    await expect(box).toHaveAttribute("data-overflowing", "false");
    await expect(scrollbar).toHaveCount(0);

    await answer(page, {
      id: 51,
      floating: false,
      stage: "listening",
      anchor: "top",
      text: LONG_TRANSCRIPT,
    });
    await expect(box).toHaveAttribute("data-overflowing", "true");
    await expect(scrollbar).toBeVisible();
    expect(
      await scrollbar.evaluate((el) => Number(getComputedStyle(el).opacity)),
    ).toBe(1);
    const visuals = await measureScrollbarVisuals(page, "section");
    expect(visuals.trackWidth).toBe(6);
    expect(
      Math.abs(visuals.trackHeight - visuals.boxHeight),
    ).toBeLessThanOrEqual(1);
    expect(visuals.trackAlpha).toBeGreaterThan(0.05);
    expect(visuals.thumbHeight).toBeGreaterThanOrEqual(18);
    expect(visuals.thumbBottom).toBeLessThanOrEqual(visuals.trackBottom + 1);
    expect(visuals.contrast).toBeGreaterThanOrEqual(3);
    await expect
      .poll(
        async () =>
          await viewport.evaluate(
            (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
          ),
      )
      .toBeLessThanOrEqual(2);
    await expect
      .poll(async () => {
        const args = await latestRegions(page);
        return Array.isArray(args?.["regions"]) ? args["regions"].length : 0;
      })
      .toBe(1);

    const rect = await box.boundingBox();
    await page.mouse.move(
      (rect?.x ?? 0) + (rect?.width ?? 0) / 2,
      (rect?.y ?? 0) + (rect?.height ?? 0) / 2,
    );
    await page.mouse.wheel(0, -140);
    await expect
      .poll(async () => await viewport.evaluate((el) => el.scrollTop))
      .toBeLessThan(
        await viewport.evaluate((el) => el.scrollHeight - el.clientHeight - 20),
      );
    const stayed = await restingScrollTop(viewport);
    await answer(page, {
      id: 51,
      floating: false,
      stage: "listening",
      anchor: "top",
      text: `${LONG_TRANSCRIPT} One more line.`,
    });
    await expect(box).toContainText("One more line.");
    expect(await restingScrollTop(viewport)).toBe(stayed);
  });
}

test("RTL transcript shows always-visible scrollbar and scrolls", async ({
  page,
}) => {
  const rtlText = Array.from(
    { length: 14 },
    (_, index) =>
      `البند ${index + 1}: يتفق الطرفان على تسليم العقد الموقع قبل يوم الجمعة.`,
  ).join(" ");
  await openPanel(page, "dark", {
    ...floating,
    stage: "listening",
    text: rtlText,
  });
  await page.evaluate(() => {
    document.documentElement.dir = "rtl";
  });
  const box = page.locator(".dictation-preview-text");
  const scrollbar = box.locator('[data-slot="scroll-area-scrollbar"]');
  const viewport = box.locator('[data-slot="scroll-area-viewport"]');
  await expect(box).toHaveAttribute("data-overflowing", "true");
  await expect(scrollbar).toBeVisible();
  const before = await viewport.evaluate((el) => el.scrollTop);
  expect(before).toBeGreaterThan(0);
  const rect = await box.boundingBox();
  await page.mouse.move(
    (rect?.x ?? 0) + (rect?.width ?? 0) / 2,
    (rect?.y ?? 0) + (rect?.height ?? 0) / 2,
  );
  await page.mouse.wheel(0, -120);
  await expect
    .poll(async () => await viewport.evaluate((el) => el.scrollTop))
    .toBeLessThan(before);
});

test("status-icon card keeps scrolling and updates region across listening, locked, finishing, and cleaningUp", async ({
  page,
}) => {
  await openPanel(page, "light", {
    id: 52,
    floating: false,
    stage: "listening",
    anchor: "top",
    text: LONG_TRANSCRIPT,
  });
  const box = page.locator(".dictation-preview-text");
  const viewport = box.locator('[data-slot="scroll-area-viewport"]');
  await expect(box).toHaveAttribute("data-overflowing", "true");

  const stages: readonly Snapshot[] = [
    {
      id: 52,
      floating: false,
      stage: "listening",
      anchor: "top",
      text: LONG_TRANSCRIPT,
    },
    {
      id: 52,
      floating: false,
      stage: "locked",
      finishKey: "fn",
      anchor: "top",
      text: LONG_TRANSCRIPT,
    },
    {
      id: 52,
      floating: false,
      stage: "finishing",
      anchor: "top",
      text: LONG_TRANSCRIPT,
    },
    {
      id: 52,
      floating: false,
      stage: "cleaningUp",
      skipKey: "taken",
      anchor: "top",
      text: LONG_TRANSCRIPT,
    },
  ];

  for (const snapshot of stages) {
    await answer(page, snapshot);
    const cardHeight = (await card(page).boundingBox())?.height ?? 0;
    await expect
      .poll(async () => {
        const args = await latestRegions(page);
        const regions = args?.["regions"];
        if (!Array.isArray(regions) || regions.length !== 1) {
          return -1;
        }
        const first: unknown = regions.at(0);
        if (
          typeof first !== "object" ||
          first === null ||
          !("height" in first) ||
          typeof first.height !== "number"
        ) {
          return -1;
        }
        return Math.abs(first.height - cardHeight);
      })
      .toBeLessThanOrEqual(1);

    await viewport.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const before = await viewport.evaluate((el) => el.scrollTop);
    expect(before).toBeGreaterThan(0);
    const rect = await box.boundingBox();
    await page.mouse.move(
      (rect?.x ?? 0) + (rect?.width ?? 0) / 2,
      (rect?.y ?? 0) + (rect?.height ?? 0) / 2,
    );
    await page.mouse.wheel(0, -120);
    await expect
      .poll(async () => await viewport.evaluate((el) => el.scrollTop))
      .toBeLessThan(before);
  }
});

test("floating pill clears stale overflow after long -> empty -> short and long -> menu -> short", async ({
  page,
}) => {
  // Case 1: long -> empty -> short in the same dictation (listening).
  await openPanel(page, "dark", {
    ...floating,
    stage: "listening",
    text: LONG_TRANSCRIPT,
  });
  const speech = page.locator('[data-slot="dictation-speech"]');
  const box = page.locator(".dictation-preview-text");
  await expect(box).toHaveAttribute("data-overflowing", "true");
  await expect(speech).toHaveAttribute("data-overflowing", "true");
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(1);

  await answer(page, {
    ...floating,
    stage: "listening",
    text: "",
  });
  await expect(speech).toHaveCount(0);
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(0);

  await answer(page, {
    ...floating,
    stage: "listening",
    text: "Short text.",
  });
  await expect(box).toHaveAttribute("data-overflowing", "false");
  await expect(speech).toHaveAttribute("data-overflowing", "false");
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(0);

  // Case 2: long -> menu open -> text becomes short -> menu closed.
  await answer(page, {
    ...floating,
    stage: "locked",
    noSoundDevice: SHORT_DEVICE,
    menuOpen: false,
    text: LONG_TRANSCRIPT,
  });
  await expect(box).toHaveAttribute("data-overflowing", "true");
  await expect(speech).toHaveAttribute("data-overflowing", "true");
  // Capsule + overflowing speech card = 2 regions.
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(2);

  await answer(page, {
    ...floating,
    stage: "locked",
    noSoundDevice: SHORT_DEVICE,
    menuOpen: true,
    text: LONG_TRANSCRIPT,
  });
  await expect(speech).toHaveCount(0);

  await answer(page, {
    ...floating,
    stage: "locked",
    noSoundDevice: SHORT_DEVICE,
    menuOpen: true,
    text: "Short text.",
  });

  await answer(page, {
    ...floating,
    stage: "locked",
    noSoundDevice: SHORT_DEVICE,
    menuOpen: false,
    text: "Short text.",
  });
  await expect(box).toHaveAttribute("data-overflowing", "false");
  await expect(speech).toHaveAttribute("data-overflowing", "false");
  // Only the capsule region (1), no speech region.
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(1);
});

test("status-icon card clears stale overflow after long -> empty -> short and long -> hidden -> short", async ({
  page,
}) => {
  await openPanel(page, "light", {
    id: 53,
    floating: false,
    stage: "listening",
    anchor: "top",
    text: LONG_TRANSCRIPT,
  });
  const box = page.locator(".dictation-preview-text");
  await expect(box).toHaveAttribute("data-overflowing", "true");
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(1);

  // long -> empty -> short
  await answer(page, {
    id: 53,
    floating: false,
    stage: "locked",
    finishKey: "fn",
    anchor: "top",
    text: "",
  });
  await expect(box).toHaveAttribute("data-overflowing", "false");
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(0);

  await answer(page, {
    id: 53,
    floating: false,
    stage: "locked",
    finishKey: "fn",
    anchor: "top",
    text: "Short text.",
  });
  await expect(box).toHaveAttribute("data-overflowing", "false");
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(0);

  // long -> hidden (unmounts DictationPreviewText) -> short
  await answer(page, {
    id: 53,
    floating: false,
    stage: "listening",
    anchor: "top",
    text: LONG_TRANSCRIPT,
  });
  await expect(box).toHaveAttribute("data-overflowing", "true");
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(1);

  await answer(page, {
    id: 53,
    floating: false,
    stage: "hidden",
    anchor: "top",
    text: "",
  });
  await expect(card(page)).toHaveCount(0);

  await answer(page, {
    id: 53,
    floating: false,
    stage: "listening",
    anchor: "top",
    text: "Short text.",
  });
  await expect(box).toHaveAttribute("data-overflowing", "false");
  await expect
    .poll(async () => {
      const args = await latestRegions(page);
      return Array.isArray(args?.["regions"]) ? args["regions"].length : -1;
    })
    .toBe(0);
});
