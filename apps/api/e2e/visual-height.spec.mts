import { expect, test } from "@playwright/test";
import type { FrameLocator, Page } from "@playwright/test";

import { VISUAL_FRAME_START_HEIGHT } from "@stll/api-contract/visual-sandbox";

import { importSourceModule } from "./source-module.helpers.mts";
import type * as VisualHelpers from "./visual-treemap.helpers";

const isVisualHelpers = (value: unknown): value is typeof VisualHelpers =>
  typeof value === "object" && value !== null && "visualOuterDocument" in value;

const loaded: { shell: string } = { shell: "" };

test.beforeAll(async () => {
  const bundle = await importSourceModule(
    new URL("visual-treemap.helpers.ts", import.meta.url),
  );
  expect(isVisualHelpers(bundle)).toBe(true);
  if (isVisualHelpers(bundle)) {
    loaded.shell = bundle.visualOuterDocument(["https://height.test"]);
  }
});

const START = VISUAL_FRAME_START_HEIGHT;
const box = (height: number) => `<div style="height:${height}px"></div>`;
// The sanitizer drops a view's sheets and its `position`, its scripts stay.
const css = (rules: string) =>
  `<script>document.head.append(Object.assign(document.createElement("style"),{textContent:"${rules}"}))</script>`;
const pinned = `${css("i{position:absolute;bottom:0;height:30px}")}<i>x</i>`;
const tallPinned = `${css("i{position:absolute;top:0;height:420px}")}<i>x</i>`;
// Shorter in a taller frame, so no frame ever fits it.
const restless = `${css("b{display:block;height:600px}@media(min-height:500px){b{height:400px}}")}<b></b>`;
const later = (script: string) =>
  `<script>setTimeout(()=>{${script};document.documentElement.dataset.changed=""},150)</script>`;

type View = { html: string; height: number; messages?: number };

// One round up to the stop, then a change of its own.
const HELD_THEN_CHANGED = 10;

/** Views and the height their frame ends at. */
const VIEWS: Record<string, View> & { "tall content": View } = {
  "short content": { html: box(200), height: START },
  "tall content": { html: box(500), height: 500 },
  "content that gets shorter": {
    html: `<div id="m" style="height:508px"></div>${later("document.querySelector('#m').style.height='500px'")}`,
    height: 500,
  },
  "content that gets shorter than the start": {
    html: `<div id="m" style="height:508px"></div>${later("document.querySelector('#m').style.height='90px'")}`,
    height: START,
  },
  "content that gets taller": {
    html: `<div id="m" style="height:90px"></div>${later("document.querySelector('#m').style.height='640px'")}`,
    height: 640,
  },
  "a last margin": {
    html: `<div style="height:400px;margin:0 0 60px"></div>`,
    height: 460,
  },
  "content positioned against the page": { html: tallPinned, height: 420 },
  "a body with its own position, important": {
    html: `${css("body{position:static!important}")}${tallPinned}`,
    height: 420,
  },
  "a positioned body": {
    html: `${css("body{position:relative}")}${tallPinned}`,
    height: 420,
  },
  "a body moved up by its margin": {
    html: `${css("body{margin:-100px 0 0}i{position:absolute;top:400px;height:100px}")}<i>x</i>`,
    height: 500,
  },
  "a fixed body with more in it": {
    html: `${css("body{height:100px;overflow:auto}")}${box(420)}`,
    height: 420,
  },
  "a footer under tall content": { html: box(500) + pinned, height: 500 },
  "a fixed body with a margin of its own": {
    html: `${css("body{margin:24px 0 0;height:100px}")}${box(420)}`,
    height: 444,
  },
  "a view that is shorter in a taller frame": { html: restless, height: 600 },
  "a view with three heights in turn": {
    html: `${css("b{display:block;height:600px}@media(min-height:390px)and (max-height:449px){b{height:500px}}@media(min-height:590px){b{height:400px}}")}<b></b>`,
    height: 600,
  },
  "a view that gets shorter after it was held": {
    html: `${restless}${later("document.querySelector('b').style.height='350px'")}`,
    height: 350,
    messages: HELD_THEN_CHANGED,
  },
  "a view that gets taller after it was held": {
    html: `${restless}${later("document.querySelector('b').style.height='700px'")}`,
    height: 700,
    messages: HELD_THEN_CHANGED,
  },
  "a view shown and hidden again and again": {
    html: `<div id="m" style="height:600px"></div><script>const m=document.querySelector("#m");let n=0;const flip=()=>{m.style.height=n%2?"600px":"400px";n+=1;if(n<7)setTimeout(flip,120);else document.documentElement.dataset.changed=""};setTimeout(flip,120)</script>`,
    height: 400,
    messages: 20,
  },
  "a view sized by its frame": {
    html: '<div style="height:60vh"></div>',
    height: START,
  },
  "a view that fills its frame": {
    html: `${css("main{position:absolute;inset:0}")}<main></main>`,
    height: START,
  },
  "a centred grid as tall as its frame": {
    html: `${css("body{display:grid;place-items:center;min-height:100vh}")}<p>x</p>`,
    height: START,
  },
  "a view that grows after it has lost its body": {
    html: `${box(500)}${later("const next=document.createElement('div');next.style.height='640px';document.body.remove();document.documentElement.append(next);stella.ready()")}`,
    height: 640,
  },
  "a view that watches its own attributes": {
    html: `<div id="m" style="height:400px"></div><script>new MutationObserver(()=>{const m=document.querySelector('#m');m.style.height=m.offsetHeight+10+'px'}).observe(document.body,{attributes:true})</script>`,
    height: 400,
  },
  "a view that watches its own size": {
    html: `<div id="m" style="height:400px"></div><script>new ResizeObserver(()=>{document.querySelector('#m').dataset.seen=document.body.offsetHeight}).observe(document.body)</script>`,
    height: 400,
  },
};

// Chromium needs at most 6, WebKit 7.
const MAX_MESSAGES = 8;
const SETTLE_FRAMES = 30;

/** Shows a view in the real shell, in a frame that follows its messages. */
const showView = async (page: Page, html: string) => {
  await page.route("https://height.test/", async (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<style>body{margin:0}</style><iframe title="View" sandbox="allow-scripts" style="display:block;width:100%;height:${START}px;border:0"></iframe>`,
    }),
  );
  await page.goto("https://height.test/");
  await page.evaluate((shell) => {
    const frame = document.querySelector("iframe");
    if (frame === null) {
      return;
    }
    frame.dataset["messages"] = "0";
    addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      const sized =
        typeof data === "object" && data !== null && "size" in data
          ? data.size
          : data;
      if (
        typeof sized !== "object" ||
        sized === null ||
        !("height" in sized) ||
        typeof sized.height !== "number"
      ) {
        return;
      }
      frame.dataset["asked"] = String(sized.height);
      if (frame.dataset["held"] === undefined) {
        frame.style.height = `${sized.height}px`;
      }
      frame.dataset["messages"] = String(Number(frame.dataset["messages"]) + 1);
    });
    // safe-html: the API-owned shell composes the bundled runtime and its guest policy.
    frame.setAttribute("srcdoc", shell);
  }, loaded.shell);
  const shell = page.frameLocator("iframe");
  await expect(shell.locator("iframe")).toHaveCount(1);
  await page.locator("iframe").evaluate((frame, markup) => {
    if (frame instanceof HTMLIFrameElement) {
      frame.contentWindow?.postMessage(
        { type: "render", title: "View", html: markup, data: {}, links: [] },
        "*",
      );
    }
  }, html);
  return { frame: page.locator("iframe"), guest: shell.frameLocator("iframe") };
};

/** A frame that answers a height with another one does it in each frame. */
const settle = async (guest: FrameLocator) => {
  await guest.locator("html").evaluate(
    async (_, frames) =>
      await new Promise<void>((resolve) => {
        const next = (left: number) => {
          if (left === 0) {
            resolve();
            return;
          }
          requestAnimationFrame(() => next(left - 1));
        };
        next(frames);
      }),
    SETTLE_FRAMES,
  );
};

for (const [name, view] of Object.entries(VIEWS)) {
  test(`the frame fits ${name}`, async ({ page }) => {
    const { frame, guest } = await showView(page, view.html);
    await expect(frame).not.toHaveAttribute("data-messages", "0");
    if (view.html.includes("dataset.changed")) {
      await expect(guest.locator("html")).toHaveAttribute("data-changed", "");
    }
    await settle(guest);
    const messages = await frame.getAttribute("data-messages");
    expect(Number(messages)).toBeLessThanOrEqual(view.messages ?? MAX_MESSAGES);
    await settle(guest);
    await expect(frame).toHaveAttribute("data-messages", messages ?? "");
    expect((await frame.boundingBox())?.height).toBe(view.height);
    const left = await guest.locator("html").evaluate((root) => ({
      cut: document.documentElement.scrollHeight - window.innerHeight,
      sheets: document.adoptedStyleSheets.length,
      style: root.querySelector("body")?.getAttribute("style") ?? null,
    }));
    expect(left).toEqual({ cut: 0, sheets: 0, style: null });
  });
}

test("an engine that cannot adopt a sheet still shows the whole view", async ({
  page,
}) => {
  // Runs in the view's frame too, before the runtime.
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "CSSStyleSheet");
    Reflect.deleteProperty(Document.prototype, "adoptedStyleSheets");
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const { frame, guest } = await showView(page, VIEWS["tall content"].html);
  await expect(frame).not.toHaveAttribute("data-messages", "0");
  expect(
    await guest
      .locator("body")
      .evaluate(() => [
        "CSSStyleSheet" in window,
        "adoptedStyleSheets" in document,
      ]),
  ).toEqual([false, false]);
  expect((await frame.boundingBox())?.height).toBe(
    VIEWS["tall content"].height,
  );
  expect(errors).toEqual([]);
});

test("a new width lets a held frame follow again", async ({ page }) => {
  const rules =
    "b{display:block;height:400px}@media(min-width:700px)and (max-height:499px){b{height:600px}}";
  const { frame } = await showView(page, `${css(rules)}<b></b>`);
  const height = async () => (await frame.boundingBox())?.height;
  await expect.poll(height).toBe(600);
  await page.setViewportSize({ width: 500, height: 720 });
  await expect.poll(height).toBe(400);
});

test("a view that changes twice in a frame that is held asks for its last height", async ({
  page,
}) => {
  const { frame, guest } = await showView(
    page,
    '<div id="m" style="height:900px"></div>',
  );
  await expect(frame).toHaveAttribute("data-asked", "900");
  await settle(guest);
  await frame.evaluate((element) => {
    if (element instanceof HTMLIFrameElement) {
      element.dataset["held"] = "";
    }
  });
  for (const height of [400, 450]) {
    await guest.locator("#m").evaluate((element, next) => {
      element.style.height = `${next}px`;
    }, height);
    await settle(guest);
    await expect(frame).toHaveAttribute("data-asked", String(height));
  }
  expect((await frame.boundingBox())?.height).toBe(900);
});
