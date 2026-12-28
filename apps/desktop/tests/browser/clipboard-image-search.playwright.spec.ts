import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { CLIPBOARD_HISTORY_CHANGED_EVENT } from "../../src/clipboard/clipboard-types";
import type { ClipboardSnapshot } from "../../src/clipboard/clipboard-types";
import { emitTauriEvent, installTauriIpc, tauriInvocations } from "./tauri-ipc";

const IMAGE = { height: 520, width: 860 };

const CONTRACT_HTML = `<body style="margin:0;background:#fff;color:#1c1c1e;font:17px/1.6 Helvetica,Arial,sans-serif">
<div style="padding:44px 52px"><b style="font-size:25px">Smlouva o dílo</b>
<p>Zhotovitel se zavazuje provést dílo řádně a včas.</p>
<p>Cena díla činí 125 000 Kč bez DPH.</p></div>`;

const picture = (id: string, copiedAt: string) => ({
  byteSize: 2048,
  copiedAt,
  groupId: null,
  groupedAt: null,
  height: IMAGE.height,
  id,
  name: null,
  sourceApp: null,
  type: "image" as const,
  width: IMAGE.width,
});

const SNAPSHOT = {
  revision: 0,
  captureStatus: "active",
  groupLimit: 24,
  groups: [],
  items: [
    picture("unread", "2026-12-22T09:03:00.000Z"),
    {
      copiedAt: "2026-12-22T09:02:00.000Z",
      groupId: null,
      groupedAt: null,
      id: "note",
      name: null,
      plainText: "Zavolat klientovi ohledně termínu",
      sourceApp: null,
      type: "text",
    },
    {
      ...picture("read", "2026-12-22T09:01:00.000Z"),
      imageText: "Smlouva o dílo\nCena díla činí 125 000 Kč bez DPH.",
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

/** The Clips window over a history whose newest picture has no words yet. */
const openClips = async (page: Page) => {
  await page.setViewportSize(IMAGE);
  await page.setContent(CONTRACT_HTML);
  const png = (await page.screenshot({ scale: "css" })).toString("base64");
  await page.setViewportSize({ height: 420, width: 1280 });
  await installTauriIpc(page, {
    windowLabel: "clipboard",
    unhandled: "resolveUndefined",
    arg: { png, snapshot: SNAPSHOT },
    handlers: ({ png: base64, snapshot }) => ({
      clipboard_get_snapshot: () => ({
        ...snapshot,
        items: snapshot.items.map((item) =>
          item.id === "unread" && Reflect.has(window, "newerPictureRead")
            ? { ...item, imageText: "Dílo předáno" }
            : item,
        ),
      }),
      clipboard_get_image_preview: () => `data:image/png;base64,${base64}`,
      get_desktop_appearance: () => "system",
      get_desktop_language: () => "en",
      registry_get_state: () => ({ status: "disconnected" }),
    }),
  });
  await page.goto("/");
  const cards = page.locator("[data-clipboard-id]");
  await expect(cards).toHaveCount(3);
  return cards;
};

/** The newest picture's words are read, so it matches the search as well. */
const readNewerPicture = async (page: Page) => {
  await page.evaluate(() => {
    Reflect.set(window, "newerPictureRead", true);
  });
  await emitTauriEvent(page, CLIPBOARD_HISTORY_CHANGED_EVENT);
};

const copiedIds = async (page: Page) =>
  (await tauriInvocations(page))
    .filter(({ command }) => command === "clipboard_copy_item")
    .map(({ args }) => args["id"]);

const RELEASE_HELD_WORK = "stella-test-release-held-work";

/**
 * Holds React's scheduled work from the moment the rail shows `id` alone. The
 * card is drawn then, and the effects of that render have yet to run: React
 * lets the browser paint in between, and native events land there. Install it
 * before the page loads; `data-held-work` says that something waits.
 */
const holdWorkOnceAlone = async (page: Page, id: string) => {
  await page.addInitScript(
    ({ cardId, releaseEvent }) => {
      const held: (() => void)[] = [];
      let holding = false;
      const onmessage = Object.getOwnPropertyDescriptor(
        MessagePort.prototype,
        "onmessage",
      );
      Object.defineProperty(MessagePort.prototype, "onmessage", {
        configurable: true,
        get(this: MessagePort): unknown {
          return onmessage?.get?.call(this);
        },
        set(this: MessagePort, handler: (event: MessageEvent) => void) {
          onmessage?.set?.call(this, (event: MessageEvent) => {
            if (!holding) {
              handler(event);
              return;
            }
            held.push(() => {
              handler(event);
            });
            document.documentElement.dataset["heldWork"] = "";
          });
        },
      });
      window.addEventListener(releaseEvent, () => {
        holding = false;
        for (const run of held.splice(0)) {
          run();
        }
      });
      const observer = new MutationObserver(() => {
        const cards = document.querySelectorAll<HTMLElement>(
          "[data-clipboard-id]",
        );
        if (
          cards.length === 1 &&
          cards.item(0).dataset["clipboardId"] === cardId
        ) {
          holding = true;
          observer.disconnect();
        }
      });
      observer.observe(document, { childList: true, subtree: true });
    },
    { cardId: id, releaseEvent: RELEASE_HELD_WORK },
  );
};

test("a picture is found by its words and keeps the selection when another turns up", async ({
  page,
}, testInfo) => {
  const cards = await openClips(page);
  await testInfo.attach("history", { body: await page.screenshot() });

  await page.getByRole("searchbox").fill("dilo");
  await expect(cards).toHaveCount(1);
  await expect(cards).toHaveAttribute("data-clipboard-id", "read");
  await expect(cards.getByRole("img").first()).toBeVisible();
  await testInfo.attach("found", { body: await page.screenshot() });

  await readNewerPicture(page);
  await expect(cards).toHaveCount(2);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect.poll(async () => await copiedIds(page)).toEqual(["read"]);
});

test("a picture turning up as the results are drawn leaves the selection on the drawn one", async ({
  page,
}) => {
  await holdWorkOnceAlone(page, "read");
  const cards = await openClips(page);

  await page.getByRole("searchbox").fill("dilo");
  await expect(cards).toHaveCount(1);
  await expect(page.locator("html[data-held-work]")).toBeAttached();
  const reads = async () =>
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "clipboard_get_snapshot",
    ).length;
  const before = await reads();
  await readNewerPicture(page);
  await expect.poll(reads).toBe(before + 1);
  await page.evaluate((name) => {
    window.dispatchEvent(new Event(name));
  }, RELEASE_HELD_WORK);

  await expect(cards).toHaveCount(2);
  await expect(
    page.locator('[data-clipboard-id][aria-current="true"]'),
  ).toHaveAttribute("data-clipboard-id", "read");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect.poll(async () => await copiedIds(page)).toEqual(["read"]);
});
