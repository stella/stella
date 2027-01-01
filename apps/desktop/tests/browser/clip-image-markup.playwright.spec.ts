import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import type { ClipboardEditorContext } from "../../src/clipboard/clipboard-types";
import ar from "../../src/i18n/langs/ar.json" with { type: "json" };
import de from "../../src/i18n/langs/de.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { measureGroupRow } from "./clipboard-group-row";
import { DESKTOP_USER_AGENTS } from "./desktop-window-harness";
import { emitTauriEvent, installTauriIpc, tauriInvocations } from "./tauri-ipc";

const IMAGE = { height: 520, width: 860 };

const INVOICE_HTML = `<body style="margin:0;background:#fff;color:#1c1c1e;font:15px/1.5 Helvetica,Arial,sans-serif">
<div style="padding:34px 44px">
<div style="display:flex;justify-content:space-between"><b style="font-size:21px;color:black">Invoice 2026-0418</b><span style="color:#666">Due 14 December 2026</span></div>
<p style="margin:18px 0 4px;color:#666">Bill to</p><div>Northgate Estates Ltd<br>IBAN GB33 BUKB 2020 1555 5555 55</div>
<table style="width:100%;margin-top:24px;border-collapse:collapse">
<tr style="color:#666;text-align:left"><th style="padding:8px 0;border-bottom:1px solid #ddd">Service</th><th style="border-bottom:1px solid #ddd">Hours</th><th style="text-align:right;border-bottom:1px solid #ddd">Amount</th></tr>
<tr><td style="padding:10px 0">Lease review, Harbour Street 12</td><td>6.5</td><td style="text-align:right">£1,625.00</td></tr>
<tr><td style="padding:10px 0">Negotiation of break clause</td><td>3.0</td><td style="text-align:right">£750.00</td></tr>
<tr><td style="padding:10px 0;border-top:1px solid #ddd"><b>Total</b></td><td style="border-top:1px solid #ddd"></td><td style="text-align:right;border-top:1px solid #ddd"><b>£2,375.00</b></td></tr>
</table><p style="color:#666;margin-top:26px">Payment terms: 14 days from receipt. Interest accrues after the due date.</p></div>`;

const imageContext = (byteSize: number) =>
  ({
    groupLimit: 24,
    groups: [],
    item: {
      byteSize,
      copiedAt: "2026-12-08T05:00:00.000Z",
      groupId: null,
      groupedAt: null,
      height: IMAGE.height,
      id: "clip-image",
      name: null,
      sourceApp: null,
      type: "image",
      width: IMAGE.width,
    },
    sourceAppVisual: null,
  }) satisfies ClipboardEditorContext;

type OpenImageClipOptions = {
  language?: "en" | "ar" | "de";
  platform?: "mac" | "windows";
  holdImageText?: boolean;
  holdSave?: boolean;
  /** What the native side reads in the picture. */
  imageText?: {
    language: "approximate" | "available" | "packMissing";
    text: string;
  };
};

const openImageClip = async (
  page: Page,
  {
    language = "en",
    platform = "windows",
    holdImageText = false,
    holdSave = false,
    imageText = { language: "available", text: "Invoice 2026-0418" },
  }: OpenImageClipOptions = {},
) => {
  await page.setViewportSize(IMAGE);
  await page.setContent(INVOICE_HTML);
  const png = await page.screenshot({ scale: "css" });
  await page.setViewportSize({ height: 520, width: 700 });
  // Copying text is offered only where the system can read it.
  await page.addInitScript((userAgent) => {
    Object.defineProperty(navigator, "userAgent", { get: () => userAgent });
  }, DESKTOP_USER_AGENTS[platform]);
  await installTauriIpc(page, {
    windowLabel: "clipboard-editor",
    unhandled: "resolveUndefined",
    arg: {
      language,
      context: imageContext(png.byteLength),
      holdImageText,
      holdSave,
      imageText,
      png: png.toString("base64"),
    },
    handlers: ({
      context,
      language: nativeLanguage,
      holdImageText: textHeld,
      holdSave: held,
      imageText: answer,
      png: base64,
    }) => ({
      clipboard_get_editor_context: () => structuredClone(context),
      clipboard_get_image: () =>
        Uint8Array.from(
          atob(base64),
          (character) => character.codePointAt(0) ?? 0,
        ).buffer,
      clipboard_copy_image_text: () => "copied",
      clipboard_read_image_text: async (args) => {
        const body: unknown = args;
        if (!(body instanceof ArrayBuffer)) {
          throw new TypeError("The picture must be sent as bytes");
        }
        const read = await createImageBitmap(
          new Blob([body], { type: "image/png" }),
        );
        const canvas = document.createElement("canvas");
        canvas.width = read.width;
        canvas.height = read.height;
        const context2d = canvas.getContext("2d");
        context2d?.drawImage(read, 0, 0);
        Reflect.set(window, "savedClip", context2d);
        if (textHeld) {
          await new Promise((resolve) => {
            Reflect.set(window, "finishImageText", resolve);
          });
        }
        return { clipboardVersion: 7, ...answer };
      },
      clipboard_get_image_preview: () => `data:image/png;base64,${base64}`,
      clipboard_save_marked_up_image: async (args) => {
        // The body arrives in place of named arguments.
        const body: unknown = args;
        if (!(body instanceof ArrayBuffer)) {
          throw new TypeError("The marked-up clip must be sent as bytes");
        }
        const saved = await createImageBitmap(
          new Blob([body], { type: "image/png" }),
        );
        const canvas = document.createElement("canvas");
        canvas.width = saved.width;
        canvas.height = saved.height;
        const context2d = canvas.getContext("2d");
        context2d?.drawImage(saved, 0, 0);
        Reflect.set(window, "savedClip", context2d);
        if (held) {
          await new Promise((resolve) => {
            Reflect.set(window, "finishSave", resolve);
          });
        }
      },
      get_desktop_appearance: () => "system",
      get_desktop_language: () => nativeLanguage,
      registry_get_state: () => ({ status: "disconnected" }),
    }),
  });
  await page.goto("/");
  const canvas = page.locator("canvas");
  await expect(canvas).toBeVisible();
  /** Drags between two points given in the image's own pixels. */
  const drag = async (
    from: readonly [number, number],
    to: readonly [number, number],
    { release = true, origin = [0, 0] as const, width = IMAGE.width } = {},
  ) => {
    const box = await canvas.boundingBox();
    if (box === null) {
      throw new TypeError("The clip image has no size");
    }
    const scale = box.width / width;
    const at = ([x, y]: readonly [number, number]) =>
      [
        box.x + (x - origin[0]) * scale,
        box.y + (y - origin[1]) * scale,
      ] as const;
    await page.mouse.move(...at(from));
    await page.mouse.down();
    await page.mouse.move(...at(to), { steps: 4 });
    if (release) {
      await page.mouse.up();
    }
  };
  const pick = async (name: string) =>
    await page.getByRole("button", { exact: true, name }).click();
  return { canvas, drag, pick };
};

const savedClip = async (page: Page, points: [number, number][]) => {
  await page.waitForFunction(() => Reflect.has(window, "savedClip"));
  return await page.evaluate((samples) => {
    const context: CanvasRenderingContext2D = Reflect.get(window, "savedClip");
    return {
      height: context.canvas.height,
      pixels: samples.map(([x, y]) => [
        ...context.getImageData(x, y, 1, 1).data,
      ]),
      width: context.canvas.width,
    };
  }, points);
};

/** Lets a held read end; the next one is held anew. */
const finishImageText = async (page: Page) => {
  await page.waitForFunction(() => Reflect.has(window, "finishImageText"));
  await page.evaluate(() => {
    const finish: () => void = Reflect.get(window, "finishImageText");
    Reflect.deleteProperty(window, "finishImageText");
    finish();
  });
};

test("a marked-up image saves as a new clip with every mark in place", async ({
  page,
}, testInfo) => {
  const { drag, pick } = await openImageClip(page);
  await expect(page.getByRole("button", { name: "Save" })).toHaveText("Save");
  await testInfo.attach("open", { body: await page.screenshot() });

  await pick("Redact");
  await drag([85, 133], [310, 156]);
  await pick("Highlight");
  await drag([40, 250], [820, 290]);
  await pick("Box");
  await drag([735, 293], [828, 326]);
  await pick("Arrow");
  await drag([640, 420], [745, 336]);
  await pick("Draw");
  await drag([44, 384], [530, 388]);
  await pick("Text");
  await drag([540, 440], [540, 440]);
  await page.keyboard.type("Check total");
  await testInfo.attach("marked", { body: await page.screenshot() });

  await page.getByRole("button", { name: "Save as new clip" }).click();
  const { height, pixels, width } = await savedClip(page, [
    [200, 140],
    [500, 255],
    [2, 2],
  ]);
  expect({ height, width }).toEqual(IMAGE);
  expect(pixels).toEqual([
    [17, 17, 17, 255],
    [255, 228, 92, 255],
    [255, 255, 255, 255],
  ]);
});

test("Escape drops the text being typed and keeps the editor open", async ({
  page,
}) => {
  const { drag, pick } = await openImageClip(page);
  await pick("Text");
  await drag([420, 452], [420, 452]);
  await page.keyboard.type("Wrong place");
  await expect(
    page.getByRole("button", { name: "Save as new clip" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("textbox", { name: "Text" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save" })).toHaveText("Save");
});

test("a crop keeps the image's own resolution and undoes", async ({
  page,
}, testInfo) => {
  const { drag, pick } = await openImageClip(page);
  await pick("Crop");
  await drag([30, 200], [830, 400], { release: false });
  await testInfo.attach("cropping", { body: await page.screenshot() });
  await page.mouse.up();
  await testInfo.attach("cropped", { body: await page.screenshot() });

  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.getByRole("button", { name: "Save as new clip" }).click();
  const { height, width } = await savedClip(page, []);
  // A drag lands on whole screen pixels, so allow what one of them spans.
  expect(Math.abs(width - 800)).toBeLessThanOrEqual(3);
  expect(Math.abs(height - 200)).toBeLessThanOrEqual(3);
});

const callsTo = async (page: Page, command: string) =>
  (await tauriInvocations(page)).filter((call) => call.command === command);

test("a save during a drag keeps the redaction on show, and saves once", async ({
  page,
}) => {
  const { canvas, drag, pick } = await openImageClip(page, { holdSave: true });
  await pick("Redact");
  await drag([85, 133], [310, 156], { release: false });
  // WebKit can deliver the shortcut before the final pointer move is painted.
  // Keep the pointer down and verify the mark is on show before saving it.
  const sample: [number, number] = [200, 140];
  const redacted = [17, 17, 17, 255];
  await expect
    .poll(
      async () =>
        await canvas.evaluate(
          (element, { point, image }) => {
            if (!(element instanceof HTMLCanvasElement)) {
              throw new TypeError("Expected the clip canvas");
            }
            const context = element.getContext("2d");
            if (!context) {
              throw new TypeError("Expected a 2D clip preview");
            }
            const x = Math.floor((point[0] * element.width) / image.width);
            const y = Math.floor((point[1] * element.height) / image.height);
            return [...context.getImageData(x, y, 1, 1).data];
          },
          { point: sample, image: IMAGE },
        ),
    )
    .toEqual(redacted);
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("ControlOrMeta+Enter");
  const { pixels } = await savedClip(page, [sample]);
  expect(pixels).toEqual([redacted]);
  expect(await callsTo(page, "clipboard_save_marked_up_image")).toHaveLength(1);
});

test("a save before the drag is drawn keeps the redaction", async ({
  page,
}) => {
  const { canvas, drag, pick } = await openImageClip(page);
  await pick("Redact");
  await drag([85, 133], [85, 133], { release: false });
  // One task: the page cannot render between the move and the shortcut.
  await canvas.evaluate((element, width) => {
    const box = element.getBoundingClientRect();
    const scale = box.width / width;
    element.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: box.x + 310 * scale,
        clientY: box.y + 156 * scale,
        pointerId: 1,
      }),
    );
    globalThis.dispatchEvent(
      new KeyboardEvent("keydown", { ctrlKey: true, key: "Enter" }),
    );
  }, IMAGE.width);
  // Encoding the clip has no set duration, so wait for the clip itself.
  const { pixels } = await savedClip(page, [[200, 140]]);
  expect(pixels).toEqual([[17, 17, 17, 255]]);
  const saves = (await tauriInvocations(page)).flatMap(({ command }) =>
    command.startsWith("clipboard_save_") ? [command] : [],
  );
  expect(saves).toEqual(["clipboard_save_marked_up_image"]);
});

test("a save that ends after the editor was dismissed leaves the next clip open", async ({
  page,
}) => {
  const { drag, pick } = await openImageClip(page, { holdSave: true });
  await pick("Box");
  await drag([735, 293], [828, 326]);
  await page.getByRole("button", { name: "Save as new clip" }).click();
  await page.waitForFunction(() => Reflect.has(window, "finishSave"));
  await emitTauriEvent(page, "clipboard-editor-session", {
    session: 1,
    type: "open",
  });
  await expect(page.getByRole("button", { name: "Save" })).toHaveText("Save");
  await page.evaluate(async () => {
    const finish: () => void = Reflect.get(window, "finishSave");
    finish();
    // The save's follow-up is all promises, which settle before a frame.
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
  });
  expect(await callsTo(page, "clipboard_close_editor")).toHaveLength(0);
});

test("a new group leaves the image where it was until it is saved", async ({
  page,
}) => {
  await openImageClip(page);
  await page.getByRole("combobox", { name: "Group" }).click();
  await page.getByRole("option", { name: "New group" }).click();
  await page.getByRole("textbox", { name: "Group name" }).fill("Invoices");
  await page.getByRole("button", { exact: true, name: "Create group" }).click();
  await expect
    .poll(async () => await callsTo(page, "clipboard_create_group"))
    .toHaveLength(1);
  const [call] = await callsTo(page, "clipboard_create_group");
  expect(call?.args).toMatchObject({ itemId: null, name: "Invoices" });
});

test("copied text is read from the picture as redacted", async ({
  page,
}, testInfo) => {
  const { canvas, drag, pick } = await openImageClip(page);
  const place = await canvas.boundingBox();
  await testInfo.attach("text-open", { body: await page.screenshot() });
  await pick("Redact");
  await drag([85, 133], [310, 156]);
  await pick("Copy text");
  await expect(page.getByRole("status")).toHaveText("Text copied.");
  await testInfo.attach("text-copied", { body: await page.screenshot() });
  const { pixels } = await savedClip(page, [[200, 140]]);
  expect(pixels).toEqual([[17, 17, 17, 255]]);

  // Another mark makes it another picture, so the message goes. The picture
  // stays put meanwhile, and the mark lands where it was drawn.
  expect(await canvas.boundingBox()).toEqual(place);
  await drag([85, 200], [310, 230]);
  await expect(page.getByRole("status")).toHaveCount(0);
  expect(await canvas.boundingBox()).toEqual(place);
  await pick("Copy text");
  await expect(page.getByRole("status")).toHaveText("Text copied.");
  const second = await savedClip(page, [[200, 215]]);
  expect(second.pixels).toEqual([[17, 17, 17, 255]]);
});

test("a missing Windows language pack is named and leads to its settings", async ({
  page,
}, testInfo) => {
  const { canvas, pick } = await openImageClip(page, {
    imageText: { language: "packMissing", text: "Invoice 2026-0418" },
  });
  const place = await canvas.boundingBox();
  await pick("Copy text");
  await expect(page.getByRole("status")).toContainText(
    "Windows is missing text recognition for this language: English.",
  );
  expect(await canvas.boundingBox()).toEqual(place);
  await testInfo.attach("text-pack", { body: await page.screenshot() });
  await pick("Open Windows settings");
  await expect
    .poll(
      async () =>
        await callsTo(page, "clipboard_open_text_recognition_settings"),
    )
    .toHaveLength(1);
});

test("a slow first read says how long it can take", async ({
  page,
}, testInfo) => {
  const { pick } = await openImageClip(page, { holdImageText: true });
  await pick("Copy text");
  const status = page.getByRole("status");
  await expect(status).toHaveText("Reading the picture…");
  await expect(status).toHaveText(
    "Still reading. The first time can take up to a minute.",
  );
  await testInfo.attach("text-slow", { body: await page.screenshot() });
  await finishImageText(page);
  await expect(status).toHaveText("Text copied.");
});

test("text redacted while the picture is read is not copied", async ({
  page,
}) => {
  const { drag, pick } = await openImageClip(page, { holdImageText: true });
  await pick("Copy text");
  await page.waitForFunction(() => Reflect.has(window, "finishImageText"));
  await pick("Redact");
  await drag([85, 133], [310, 156]);
  await expect(page.getByRole("status")).toHaveCount(0);
  await finishImageText(page);

  // Asked again, it copies the text of the redacted picture, and only that.
  await pick("Copy text");
  await page.waitForFunction(() => Reflect.has(window, "finishImageText"));
  expect(await callsTo(page, "clipboard_copy_image_text")).toHaveLength(0);
  await finishImageText(page);
  await expect(page.getByRole("status")).toHaveText("Text copied.");
  expect(await callsTo(page, "clipboard_copy_image_text")).toHaveLength(1);
  const { pixels } = await savedClip(page, [[200, 140]]);
  expect(pixels).toEqual([[17, 17, 17, 255]]);
});

test("text read without the language's accents says so", async ({ page }) => {
  const { pick } = await openImageClip(page, {
    imageText: { language: "approximate", text: "Najemce plati najemne" },
  });
  await pick("Copy text");
  await expect(page.getByRole("status")).toHaveText(
    "Text copied, but accents may be wrong.",
  );
});

for (const [platform, language] of [
  ["windows", "en"],
  ["mac", "ar"],
] as const) {
  test(`the new group form leaves the picture its size on ${platform} in ${language}`, async ({
    page,
  }, testInfo) => {
    const messages = language === "ar" ? ar : en;
    await openImageClip(page, { platform, language });
    const header = page.locator("main header");
    await expect(
      header.getByRole("textbox", { name: messages.clipboard.clipName }),
    ).toBeVisible();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const initial = await page.locator("canvas").first().boundingBox();
    for (const name of [
      messages.clipboard.imageTextCopy,
      messages.shortcut.action.undo,
      messages.shortcut.action.redo,
    ]) {
      await expect(
        page.getByRole("button", { name, exact: true }),
      ).toBeInViewport({ ratio: 1 });
    }
    await testInfo.attach("image-editor", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await page.getByRole("combobox").click();
    await page
      .getByRole("option", { name: messages.clipboard.newGroupOption })
      .click();
    await expect(
      page.getByRole("group", { name: messages.clipboard.createGroup }),
    ).toBeVisible();
    await measureGroupRow(page.locator("main"));
    await testInfo.attach("group-editor", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    expect(await page.locator("canvas").first().boundingBox()).toEqual(initial);
    expect(initial?.height).toBeGreaterThan(300);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("combobox")).toBeFocused();
  });
}

test("a preview shown while a tall picture loads stays in its frame", async ({
  page,
}, testInfo) => {
  const size = { height: 1154, width: 868 };
  await page.setViewportSize(size);
  await page.setContent(INVOICE_HTML);
  const png = await page.screenshot({ scale: "css" });
  await page.setViewportSize({ height: 720, width: 1000 });
  const context = imageContext(png.byteLength);
  await installTauriIpc(page, {
    windowLabel: "clipboard-editor",
    unhandled: "resolveUndefined",
    arg: {
      context: { ...context, item: { ...context.item, ...size } },
      png: png.toString("base64"),
    },
    handlers: ({ context: opened, png: base64 }) => ({
      clipboard_get_editor_context: () => structuredClone(opened),
      // The full-size picture never arrives.
      clipboard_get_image: async () => {
        await new Promise(() => {});
      },
      clipboard_get_image_preview: () => `data:image/png;base64,${base64}`,
      get_desktop_appearance: () => "system",
      get_desktop_language: () => "en",
      registry_get_state: () => ({ status: "disconnected" }),
    }),
  });
  await page.goto("/");
  const picture = page.getByRole("img", { exact: true, name: "Image" });
  await expect(picture).toHaveAttribute("src", /^data:/u);
  await testInfo.attach("preview", { body: await page.screenshot() });

  const shown = await picture.boundingBox();
  const save = await page.getByRole("button", { name: "Save" }).boundingBox();
  if (shown === null || save === null) {
    throw new TypeError("The preview or the Save button has no size");
  }
  expect(shown.height).toBeGreaterThan(150);
  expect(shown.y + shown.height).toBeLessThan(save.y);
  expect(shown.width).toBeLessThanOrEqual(size.width);
});

test("custom ink edits the current word as one step and exports both colours", async ({
  page,
}) => {
  const { drag, pick } = await openImageClip(page);
  await drag([100, 460], [300, 460]);
  await pick("Text");
  await drag([420, 460], [420, 460]);
  const text = page.getByRole("textbox", { name: "Text", exact: true });
  await text.fill("TOTAL");
  await pick("Blue");
  await expect(text).toBeFocused();
  await expect(text).toHaveCSS("color", "rgb(57, 139, 208)");
  await text.press("Shift+Tab");
  await expect(
    page.getByRole("button", { name: "Red", exact: true }),
  ).toBeFocused();
  const custom = page.getByRole("button", { name: "More colors" });
  await custom.press("Enter");
  const area = page.getByRole("slider", { name: "Saturation and brightness" });
  await area.press("ArrowRight");
  const bounds = await area.boundingBox();
  if (!bounds) {
    throw new TypeError("Expected the colour field");
  }
  await page.mouse.move(bounds.x + 20, bounds.y + 20);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 80, bounds.y + 40, { steps: 5 });
  await page.mouse.up();
  const hex = page.getByRole("textbox", { name: "Custom hex color" });
  await hex.fill("167A56");
  await expect(text).toHaveCSS("color", "rgb(22, 122, 86)");
  await hex.press("Escape");
  await expect(text).toBeFocused();
  await expect(custom).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(text).toHaveValue("TOTAL");
  await text.click();
  await custom.click();
  await expect(hex).toHaveValue("167A56");
  await hex.press("Escape");
  await expect(text).toHaveValue("TOTAL");
  await text.press("Enter");
  await pick("Undo");
  await pick("Undo");
  await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();
  await pick("Redo");
  await pick("Redo");
  await pick("White");
  await pick("Save as new clip");
  await savedClip(page, []);
  const colors = await page.evaluate(() => {
    const context: CanvasRenderingContext2D = Reflect.get(window, "savedClip");
    const hasPixel = (x: number, rgb: number[]) => {
      const { data } = context.getImageData(x, 440, 120, 40);
      return data.some(
        (_, i) =>
          i % 4 === 0 && rgb.every((channel, j) => data[i + j] === channel),
      );
    };
    return {
      arrow: hasPixel(200, [229, 72, 77]),
      text: hasPixel(410, [22, 122, 86]),
    };
  });
  expect(colors).toEqual({ arrow: true, text: true });
});

test("multiply highlights tint the paper and leave black lettering black", async ({
  page,
}) => {
  const { pick, drag } = await openImageClip(page);
  await pick("Blue");
  await pick("Highlight");
  const palette = page.getByRole("group", { name: "Color", exact: true });
  await expect(palette.getByRole("button")).toHaveCount(4);
  await expect(palette.getByRole("button", { name: "Yellow" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await pick("Light blue");
  await drag([20, 20], [340, 80]);
  await pick("More colors");
  const hex = page.getByRole("textbox", { name: "Custom hex color" });
  await hex.fill("FFDDAA");
  await hex.press("Escape");
  await drag([370, 20], [520, 80]);
  await pick("Redact");
  await expect(palette).toBeHidden();
  await pick("Crop");
  await expect(palette).toBeHidden();
  await pick("Draw");
  await expect(palette.getByRole("button", { name: "Blue" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await pick("Highlight");
  await expect(
    palette.getByRole("button", { name: "More colors" }),
  ).toHaveAttribute("aria-pressed", "true");
  await pick("Save as new clip");
  const { pixels } = await savedClip(page, [
    [300, 42],
    [400, 42],
  ]);
  expect(pixels).toEqual([
    [169, 216, 251, 255],
    [255, 221, 170, 255],
  ]);
  const black = await page.evaluate(() => {
    const context: CanvasRenderingContext2D = Reflect.get(window, "savedClip");
    const { data } = context.getImageData(45, 34, 170, 33);
    return data.some(
      (r, i) =>
        i % 4 === 0 &&
        r === 0 &&
        data[i + 1] === 0 &&
        data[i + 2] === 0 &&
        data[i + 3] === 255,
    );
  });
  expect(black).toBe(true);
});

for (const language of ["en", "ar", "de"] as const) {
  test(`at minimum size all picture controls fit in ${language}`, async ({
    page,
  }) => {
    const messages = { en, ar, de }[language];
    await page.emulateMedia({
      reducedMotion: "reduce",
      colorScheme: language === "ar" ? "dark" : "light",
    });
    const { canvas, drag, pick } = await openImageClip(page, {
      language,
      platform: "mac",
    });
    await page.setViewportSize({ width: 560, height: 420 });
    await page.evaluate(async () => await document.fonts.ready);
    await drag([140, 240], [310, 310]);
    const palette = page.getByRole("group", {
      name: messages.clipboard.markupColor,
      exact: true,
    });
    await expect(palette.getByRole("button")).toHaveCount(6);
    await expect(canvas).toBeInViewport({ ratio: 1 });
    for (const button of await page.getByRole("button").all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await pick(messages.clipboard.customColor);
    const field = page.getByRole("textbox", {
      name: messages.clipboard.customHexColor,
    });
    await expect(field).toBeInViewport({ ratio: 1 });
    await field.press("Escape");
    await expect(field).toBeHidden();
    await expect(
      page.getByRole("button", { name: messages.clipboard.saveAsNewClip }),
    ).toBeVisible();
  });
}

const chooseCustom = async (page: Page, hex: string) => {
  await page.getByRole("button", { name: "More colors" }).click();
  const field = page.getByRole("textbox", { name: "Custom hex color" });
  await field.fill(hex);
  await field.press("Escape");
  await expect(field).toBeHidden();
};

test("a remembered custom swatch applies its ink when opened", async ({
  page,
}) => {
  const { pick, drag } = await openImageClip(page);
  await chooseCustom(page, "112233");
  await pick("Red");
  await pick("More colors");
  const field = page.getByRole("textbox", { name: "Custom hex color" });
  await expect(field).toHaveValue("112233");
  await field.press("Escape");
  await expect(page.getByRole("button", { name: "More colors" })).toBeFocused();
  await drag([100, 460], [300, 460]);
  await pick("Save as new clip");
  const { pixels } = await savedClip(page, [[294, 460]]);
  expect(pixels).toEqual([[17, 34, 51, 255]]);
});

test("ink and highlighter recall only their own custom colours", async ({
  page,
}) => {
  const { pick } = await openImageClip(page);
  await chooseCustom(page, "112233");
  await pick("Red");
  await pick("Highlight");
  await pick("More colors");
  const field = page.getByRole("textbox", { name: "Custom hex color" });
  expect(await field.inputValue()).toBe("FFE45C");
  await field.fill("FFEEDD");
  await field.press("Escape");
  await pick("Yellow");
  for (const [tool, color] of [
    ["Box", "112233"],
    ["Highlight", "FFEEDD"],
  ] as const) {
    await pick(tool);
    await pick("More colors");
    await expect(field).toHaveValue(color);
    await field.press("Escape");
  }
});

for (const close of ["Escape", "Enter"] as const) {
  test(`closing custom ink with ${close} resumes the text at its caret`, async ({
    page,
  }) => {
    const { pick, drag } = await openImageClip(page);
    await pick("Text");
    await drag([220, 450], [220, 450]);
    const text = page.getByRole("textbox", { name: "Text", exact: true });
    await text.fill("Te t");
    await text.press("ArrowLeft");
    await text.press("Backspace");
    await pick("More colors");
    const field = page.getByRole("textbox", { name: "Custom hex color" });
    await field.fill("119966");
    await field.press(close);
    await expect(field).toBeHidden();
    await expect(text).toBeFocused();
    await page.keyboard.type("x");
    await expect(text).toHaveValue("Text");
    await page.keyboard.press("Escape");
    await expect(text).toHaveCount(0);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save" })).toHaveText("Save");
  });
}

test("saving freezes an open custom palette", async ({ page }) => {
  const { pick, drag } = await openImageClip(page, { holdSave: true });
  await drag([100, 460], [300, 460]);
  await pick("More colors");
  const field = page.getByRole("textbox", { name: "Custom hex color" });
  await field.fill("112233");
  await field.press("ControlOrMeta+Enter");
  await savedClip(page, []);
  await expect(field).toBeHidden();
  const trigger = page.getByRole("button", { name: "More colors" });
  await expect(trigger).toBeDisabled();
  await expect(trigger).toHaveCSS("opacity", "0.64");
});

test("custom ink and highlights leave redactions opaque even when saved mid-drag", async ({
  page,
}) => {
  const { pick, drag } = await openImageClip(page);
  await pick("Redact");
  await drag([180, 430], [240, 480]);
  await pick("Highlight");
  await chooseCustom(page, "ABCDEF");
  await drag([150, 430], [250, 480]);
  await pick("Arrow");
  await chooseCustom(page, "112233");
  await drag([100, 460], [300, 460], { release: false });
  await page.keyboard.press("ControlOrMeta+Enter");
  const { pixels } = await savedClip(page, [
    [200, 460],
    [160, 440],
    [294, 460],
  ]);
  expect(pixels).toEqual([
    [17, 17, 17, 255],
    [171, 205, 239, 255],
    [17, 34, 51, 255],
  ]);
});

for (const action of ["Undo", "Highlight", "Name", "header"] as const) {
  test(`a press on ${action} finishes the draft behind the custom picker`, async ({
    page,
  }) => {
    const { pick, drag } = await openImageClip(page);
    await page.setViewportSize({ width: 1100, height: 650 });
    await pick("Text");
    await drag([420, 460], [420, 460]);
    const text = page.getByRole("textbox", { name: "Text", exact: true });
    await text.fill("TOTAL");
    await pick("More colors");
    const field = page.getByRole("textbox", { name: "Custom hex color" });
    await field.fill("167A56");
    if (action === "Name") {
      const name = page.getByRole("textbox", { name: "Name", exact: true });
      await name.click();
      await expect(
        page.locator('[data-slot="color-picker-custom-popup"]'),
      ).toHaveCount(0);
      await expect(name).toBeFocused();
      await page.keyboard.type("X");
      await expect(name).toHaveValue(/X/u);
    } else if (action === "header") {
      await page.locator("header h1").click();
    } else {
      await pick(action);
    }
    await expect(
      page.locator('[data-slot="color-picker-custom-popup"]'),
    ).toHaveCount(0);
    expect(await text.count()).toBe(0);
    if (action === "Undo") {
      await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();
      await pick("Redo");
    } else if (action === "Highlight") {
      await pick("Light blue");
    }
    await pick("Save as new clip");
    await savedClip(page, []);
    const green = await page.evaluate(() => {
      const context: CanvasRenderingContext2D = Reflect.get(
        window,
        "savedClip",
      );
      const { data } = context.getImageData(410, 440, 120, 40);
      return data.some(
        (channel, i) =>
          i % 4 === 0 &&
          channel === 22 &&
          data[i + 1] === 122 &&
          data[i + 2] === 86,
      );
    });
    expect(green).toBe(true);
  });
}

test("Name keeps the caret when leaving custom ink without a text draft", async ({
  page,
}) => {
  const { pick } = await openImageClip(page);
  await pick("More colors");
  const field = page.getByRole("textbox", { name: "Custom hex color" });
  await field.fill("167A56");
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await name.click();
  await expect(
    page.locator('[data-slot="color-picker-custom-popup"]'),
  ).toHaveCount(0);
  expect(
    await name.evaluate((element) => element === document.activeElement),
  ).toBe(true);
});
