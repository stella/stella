import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

/** The visible letters and digits set in the product's typeface that no face
 *  the app loaded itself draws at their weight. A face installed on the
 *  computer is not in `document.fonts`, so a window that only looks right
 *  because of one fails; so does a weight the browser would make up. Text on
 *  another stack (code, the clipboard's system typeface) is left out.
 *
 *  Runs in the page, so it uses nothing from this module. */
const undrawnLetters = (): string[] => {
  const unquoted = (family: string) =>
    family.trim().replaceAll(/^["']|["']$/gu, "");
  const loaded = [...document.fonts]
    .filter(({ status }) => status === "loaded")
    .map(({ family, unicodeRange, weight }) => {
      const [lightest = weight, heaviest = lightest] = weight.split(" ");
      return {
        family: unquoted(family),
        heaviest: Number(heaviest),
        lightest: Number(lightest),
        ranges: unicodeRange.split(",").map((range) => {
          const [from = "", to = from] = range.trim().slice(2).split("-");
          return {
            from: Number.parseInt(from, 16),
            to: Number.parseInt(to, 16),
          };
        }),
      };
    });
  const undrawn = new Set<string>();
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const { parentElement: owner, textContent } = texts.currentNode;
    if (
      !owner?.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    ) {
      continue;
    }
    const { fontFamily, fontWeight } = getComputedStyle(owner);
    const weight = Number(fontWeight);
    const stack = fontFamily.split(",").map(unquoted);
    // The product's stack names its faces before the generic families.
    const own = stack.slice(0, Math.max(stack.indexOf("ui-sans-serif"), 0));
    if (own.length === 0) {
      continue;
    }
    for (const letter of textContent?.match(/[\p{L}\p{N}]/gu) ?? []) {
      const code = letter.codePointAt(0) ?? 0;
      const drawn = loaded.some(
        ({ family, heaviest, lightest, ranges }) =>
          own.includes(family) &&
          lightest <= weight &&
          weight <= heaviest &&
          ranges.some(({ from, to }) => from <= code && code <= to),
      );
      if (!drawn) {
        undrawn.add(`${letter} at ${weight}`);
      }
    }
  }
  return [...undrawn];
};

/** The letters on screen now that the app has no face of its own for. */
export const lettersWithoutAppFace = async (page: Page) => {
  await page.evaluate(async () => {
    // Faces load once layout asks for them.
    document.body.getBoundingClientRect();
    await document.fonts.ready;
  });
  return await page.evaluate(undrawnLetters);
};

/** What goes wrong with the app's typeface files: not one can be read, or none
 *  is ever answered. */
export const TYPEFACE_FAULTS = ["refused", "stalled"] as const;

const isTypeface = ({ pathname }: URL) => pathname.endsWith(".woff2");

/** Keeps the typeface files from the page. Call before `page.goto`. */
export const withholdTypefaces = async (
  page: Page,
  fault: (typeof TYPEFACE_FAULTS)[number],
) => {
  await page.route(isTypeface, async (route) => {
    if (fault === "refused") {
      await route.abort();
    }
  });
};

/** Several frames, and well within the time a window waits for its letters. */
const TYPEFACE_DELAY_MS = 200;

/** Brings the typeface files some frames late, or once `until` is over, so a
 *  window that draws its text without waiting for them is seen doing it. Call
 *  before `page.goto`. */
export const delayTypefaces = async (
  page: Page,
  until: () => Promise<unknown> = async () => await sleep(TYPEFACE_DELAY_MS),
) => {
  await page.route(isTypeface, async (route) => {
    await until();
    await route.continue();
  });
};

const FRAMES_GLOBAL = "__DESKTOP_TEXT_FRAMES__";

/** Looks at every frame from the page's start. Call before `page.goto`. */
export const watchTextFrames = async (page: Page) => {
  await page.addInitScript(`(() => {
    const undrawnLetters = ${undrawnLetters.toString()};
    const seen = { firstText: "", undrawn: [] };
    window[${JSON.stringify(FRAMES_GLOBAL)}] = seen;
    const look = () => {
      if (document.body) {
        const visible = [...document.body.querySelectorAll("h1, p, button")]
          .filter((element) => element.checkVisibility({ opacityProperty: true }))
          .map(({ textContent }) => textContent.trim())
          .filter((text) => text !== "");
        seen.firstText ||= visible.join("\\n");
        seen.undrawn.push(...undrawnLetters());
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  })()`);
};

type TextFrames = { firstText: string; undrawn: string[] };

const isTextFrames = (value: unknown): value is TextFrames =>
  typeof value === "object" &&
  value !== null &&
  "firstText" in value &&
  typeof value.firstText === "string" &&
  "undrawn" in value &&
  Array.isArray(value.undrawn);

/** What the frames so far drew: the first one's text, and every letter one of
 *  them drew before its face was there. What the page shows now is in it: the
 *  next frame is looked at first. */
export const textFrames = async (page: Page): Promise<TextFrames> => {
  const frames = await page.evaluate(async (global): Promise<unknown> => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        resolve();
      });
    });
    return Reflect.get(window, global);
  }, FRAMES_GLOBAL);
  return isTextFrames(frames)
    ? frames
    : panic("The frames are not looked at: call watchTextFrames first.");
};
