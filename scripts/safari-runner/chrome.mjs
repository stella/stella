// The same steps in Chrome, as the control: the driver's calls on Playwright.
import { chromium } from "@playwright/test";

import { wait } from "./driver.mjs";

const KEYS = new Map([
  ["\uE03D", "Meta"],
  ["\uE010", "End"],
  ["\uE012", "ArrowLeft"],
  ["\uE007", "Enter"],
]);

export const openChrome = async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1024, height: 680 },
  });
  const tabs = new Map();
  const elements = new Map();
  let made = 0;
  let current;
  const name = (kind) => {
    made += 1;
    return `${kind}${made}`;
  };
  const newTab = async () => {
    current = name("tab");
    tabs.set(current, await context.newPage());
    return current;
  };
  const tab = () => tabs.get(current);
  await newTab();
  return {
    capabilities: { browserVersion: `Chrome ${browser.version()}` },
    go: async (url) => {
      await tab().goto(url, { waitUntil: "commit" });
    },
    element: async (source, ...args) => {
      const handle = await tab().evaluateHandle(
        ([script, values]) => new Function(script).apply(null, values),
        [source, args],
      );
      const element = handle.asElement();
      if (element === null) {
        return undefined;
      }
      const id = name("element");
      elements.set(id, element);
      return id;
    },
    click: async (id) => await elements.get(id).click({ timeout: 2000 }),
    chord: async (...keys) =>
      await tab().keyboard.press(
        keys.map((key) => KEYS.get(key) ?? key).join("+"),
      ),
    keys: async (...parts) => {
      for (const part of parts) {
        const key = KEYS.get(part);
        if (key === undefined) {
          await tab().keyboard.type(part);
        } else {
          await tab().keyboard.press(key);
        }
      }
    },
    window: async () => current,
    newTab,
    toTab: async (id) => {
      current = id;
      await tab().bringToFront();
    },
    closeTab: async () => {
      await tab().close();
      tabs.delete(current);
    },
    oneTab: async () => {
      const [first, ...others] = tabs.keys();
      for (const id of others) {
        await tabs.get(id).close();
        tabs.delete(id);
      }
      current = first;
      await wait(100);
    },
    evaluate: async (source) =>
      await tab().evaluate((script) => new Function(script)(), source),
    evaluateAsync: async (source, ...args) =>
      await tab().evaluate(
        async ([script, values]) => {
          try {
            const run = new Function(
              "args",
              `return (async () => {${script}})()`,
            );
            return { value: await run(values) };
          } catch (error) {
            return { error: String(error) };
          }
        },
        [source, args],
      ),
    quit: async () => await browser.close(),
  };
};
