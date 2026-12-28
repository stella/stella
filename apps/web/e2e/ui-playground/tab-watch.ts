/** Reports which side answers when a key press does not return. */
import type { Page } from "@playwright/test";

import { expect } from "../helpers/stable-geometry";

const within = async <T>(work: Promise<T>, timeout: number) => {
  const answers: (T | string)[] = [];
  const settle = async () => {
    try {
      answers.push(await work);
    } catch (error) {
      answers.push(`error: ${String(error).slice(0, 200)}`);
    }
  };
  void settle();
  try {
    await expect.poll(() => answers.length, { timeout }).toBe(1);
  } catch {
    return "no answer";
  }
  return answers.at(0) ?? "no answer";
};

export const pressTabWatched = async (page: Page) => {
  const browser = page.context().browser();
  if (browser === null) {
    throw new Error("The page has no browser.");
  }
  const cdp = await page.context().newCDPSession(page);
  const root = await browser.newBrowserCDPSession();
  const pressed = page.keyboard.press("Tab").then(() => "returned" as const);
  const first = await within(pressed, 20_000);
  if (first === "returned") {
    return;
  }
  const cpu = async () => {
    const info = await within(root.send("SystemInfo.getProcessInfo"), 5000);
    return typeof info === "string"
      ? info
      : info.processInfo.map(
          ({ type, id, cpuTime }) => `${type}:${id}:${cpuTime}`,
        );
  };
  const report = {
    first,
    browserVersion: await within(root.send("Browser.getVersion"), 5000),
    cpuBefore: await cpu(),
    renderer: await within(
      cdp.send("Runtime.evaluate", {
        expression:
          "JSON.stringify({focus: document.hasFocus(), visible: document.visibilityState, active: document.activeElement?.outerHTML?.slice(0, 120)})",
        returnByValue: true,
      }),
      5000,
    ),
    frame: await within(
      cdp.send("Runtime.evaluate", {
        expression:
          "new Promise((r) => requestAnimationFrame(() => r('frame')))",
        awaitPromise: true,
        returnByValue: true,
      }),
      5000,
    ),
    cpuAfter: await cpu(),
    later: await within(pressed, 30_000),
  };
  console.log(`TAB-HANG ${JSON.stringify(report)}`);
  throw new Error("Tab did not return within 20 s");
};
