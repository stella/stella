import { expect, test } from "@playwright/test";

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

test("a picture is found by its words and keeps the selection when another turns up", async ({
  page,
}, testInfo) => {
  await page.setViewportSize(IMAGE);
  await page.setContent(CONTRACT_HTML);
  const png = (await page.screenshot({ scale: "css" })).toString("base64");
  await page.setViewportSize({ height: 420, width: 1280 });
  await installTauriIpc(page, {
    windowLabel: "clipboard",
    unhandled: "resolveUndefined",
    arg: { png, snapshot: SNAPSHOT },
    handlers: ({ png: base64, snapshot }) => {
      let reads = 0;
      return {
        // The second read finds the words of the newer picture too.
        clipboard_get_snapshot: () => {
          reads += 1;
          return {
            ...snapshot,
            items: snapshot.items.map((item) =>
              item.id === "unread" && reads > 1
                ? { ...item, imageText: "Dílo předáno" }
                : item,
            ),
          };
        },
        clipboard_get_image_preview: () => `data:image/png;base64,${base64}`,
        get_desktop_appearance: () => "system",
        get_desktop_language: () => "en",
        registry_get_state: () => ({ status: "disconnected" }),
      };
    },
  });
  await page.goto("/");
  const cards = page.locator("[data-clipboard-id]");
  await expect(cards).toHaveCount(3);
  await testInfo.attach("history", { body: await page.screenshot() });

  await page.getByRole("searchbox").fill("dilo");
  await expect(cards).toHaveCount(1);
  await expect(cards).toHaveAttribute("data-clipboard-id", "read");
  await expect(cards.getByRole("img").first()).toBeVisible();
  await testInfo.attach("found", { body: await page.screenshot() });

  await emitTauriEvent(page, CLIPBOARD_HISTORY_CHANGED_EVENT);
  await expect(cards).toHaveCount(2);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "clipboard_copy_item")
        .map(({ args }) => args?.["id"]),
    )
    .toEqual(["read"]);
});
