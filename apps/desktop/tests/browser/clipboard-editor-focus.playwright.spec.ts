import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { DEFAULT_CLIPBOARD_GROUP_COLOR } from "../../src/clipboard/clipboard-style";
import { isClipboardEditorContext } from "../../src/clipboard/clipboard-types";
import type { ClipboardEditorContext } from "../../src/clipboard/clipboard-types";
import { installTauriIpc } from "./tauri-ipc";

const EDITOR_CONTEXT = {
  groupLimit: 24,
  groups: [{ color: DEFAULT_CLIPBOARD_GROUP_COLOR, id: "work", name: "Work" }],
  item: {
    copiedAt: "2026-09-08T05:00:00.000Z",
    groupId: null,
    groupedAt: null,
    id: "clip-1",
    name: "Quarterly memo",
    plainText: "Quarterly memo body",
    sourceApp: null,
    type: "text",
  },
  sourceAppVisual: null,
} satisfies ClipboardEditorContext;

const openEditor = async (
  page: Page,
  context: ClipboardEditorContext = EDITOR_CONTEXT,
) => {
  expect(isClipboardEditorContext(context)).toBe(true);
  await installTauriIpc(page, {
    windowLabel: "clipboard-editor",
    unhandled: "resolveUndefined",
    arg: { editorContext: context },
    handlers: ({ editorContext }) => ({
      clipboard_get_editor_context: () => structuredClone(editorContext),
      get_desktop_appearance: () => "system",
      get_desktop_language: () => "en",
      registry_get_state: () => ({ status: "disconnected" }),
    }),
  });
  await page.goto("/");
};

test("an opened clip takes typing in its text without a click", async ({
  page,
}) => {
  await openEditor(page);
  const text = page.getByRole("textbox", { name: "Clip text" });
  await expect(text).toBeFocused();
  await page.keyboard.type("Draft: ");
  await expect(text).toHaveText("Draft: Quarterly memo body");
});

/** Types `text` with the keyboard and expects it at the caret's old place. */
const expectTypingAfterFirstWord = async (page: Page, text: string) => {
  const body = page.getByRole("textbox", { name: "Clip text" });
  await expect(body).toBeFocused();
  await page.keyboard.type(text);
  await expect(body).toHaveText(`Quarterly${text} memo body`);
};

const placeCaretAfterFirstWord = async (page: Page) => {
  await expect(page.getByRole("textbox", { name: "Clip text" })).toBeFocused();
  await page.keyboard.press("Home");
  for (const _character of "Quarterly") {
    await page.keyboard.press("ArrowRight");
  }
};

test("a press on empty space keeps the caret", async ({ page }) => {
  await openEditor(page);
  await placeCaretAfterFirstWord(page);
  // The strip beside the formatting buttons.
  const strip = page
    .getByRole("button", { name: "Bold", exact: true })
    .locator("..");
  const box = await strip.boundingBox();
  if (box === null) {
    throw new TypeError("The formatting strip is not shown");
  }
  await page.mouse.click(box.x + box.width - 12, box.y + box.height / 2);
  await expectTypingAfterFirstWord(page, "!");
});

test("choosing a group with the pointer gives the caret back", async ({
  page,
}) => {
  await openEditor(page);
  await placeCaretAfterFirstWord(page);
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "Work" }).click();
  await expect(page.getByRole("combobox")).toContainText("Work");
  await expectTypingAfterFirstWord(page, "!");
});

test("leaving the new group form gives the caret back", async ({ page }) => {
  await openEditor(page);
  await placeCaretAfterFirstWord(page);
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "New group…" }).click();
  const form = page.getByRole("group", { name: "New group" });
  await expect(form.getByRole("textbox")).toBeFocused();
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toBeHidden();
  await expectTypingAfterFirstWord(page, "!");
});

test("typing while nothing holds focus goes to the text", async ({ page }) => {
  await openEditor(page);
  await placeCaretAfterFirstWord(page);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await page.keyboard.type("!");
  await expect(page.getByRole("textbox", { name: "Clip text" })).toHaveText(
    "Quarterly! memo body",
  );
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`the clip name field shows its caret and focus state (${colorScheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await openEditor(page);

    const name = page.locator("[data-clipboard-editor-name]");
    await expect(name).toHaveValue("Quarterly memo");
    await name.click();
    await page.keyboard.type(" v2");
    await expect(name).toHaveValue("Quarterly memo v2");

    const state = await name.evaluate((input) => {
      const style = getComputedStyle(input);
      const wrapper = input.closest('[data-slot="input-control"]');
      const wrapperStyle = wrapper ? getComputedStyle(wrapper) : null;
      return {
        active: document.activeElement === input,
        caretColor: style.caretColor,
        focusVisible: input.matches(":focus-visible"),
        hasFocus: document.hasFocus(),
        userSelect:
          style.userSelect || style.getPropertyValue("-webkit-user-select"),
        wrapperBoxShadow: wrapperStyle?.boxShadow ?? null,
      };
    });

    expect(state.active).toBe(true);
    expect(state.focusVisible).toBe(true);
    expect(state.hasFocus).toBe(true);
    expect(state.userSelect).not.toBe("none");
    expect(state.caretColor).not.toMatch(/transparent|rgba\(0, 0, 0, 0\)/u);
    // The focus ring is the wrapper's 3px ring shadow.
    expect(state.wrapperBoxShadow).toContain("3px");
  });
}

const UNBROKEN_LINE = "x".repeat(2000);

for (const item of [
  { ...EDITOR_CONTEXT.item, plainText: UNBROKEN_LINE },
  {
    ...EDITOR_CONTEXT.item,
    html: `<pre>${UNBROKEN_LINE}</pre>`,
    plainText: UNBROKEN_LINE,
    type: "formattedText",
  },
] satisfies ClipboardEditorContext["item"][]) {
  test(`a long unbroken ${item.type} line wraps instead of scrolling sideways`, async ({
    page,
  }) => {
    await openEditor(page, { ...EDITOR_CONTEXT, item });
    const text = page.getByRole("textbox", { name: "Clip text" });
    await expect(text).toContainText(UNBROKEN_LINE);

    const overflow = await text.evaluate((body) => ({
      clientWidth: body.clientWidth,
      scrollWidth: body.scrollWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
  });
}

// The clipboard sanitizer keeps cell widths up to 800pt, so cells can add up
// to more than the editor body.
const WIDE_TABLE_HTML = `<table><tbody><tr>${["First", "Second", "Third"]
  .map((cell) => `<td style="width: 300pt">${cell}</td>`)
  .join("")}</tr></tbody></table>`;

test("a table wider than the editor body stays reachable by scrolling", async ({
  page,
}) => {
  await openEditor(page, {
    ...EDITOR_CONTEXT,
    item: {
      ...EDITOR_CONTEXT.item,
      html: WIDE_TABLE_HTML,
      plainText: "First\tSecond\tThird",
      type: "formattedText",
    },
  });
  const text = page.getByRole("textbox", { name: "Clip text" });
  const lastCell = text.getByRole("cell", { name: "Third" });
  await expect(lastCell).toBeAttached();

  const layout = await text.evaluate((body) => {
    const style = getComputedStyle(body);
    return {
      clientWidth: body.clientWidth,
      overflowX: style.overflowX,
      scrollWidth: body.scrollWidth,
    };
  });
  expect(layout.scrollWidth).toBeGreaterThan(layout.clientWidth);
  expect(layout.overflowX).not.toBe("hidden");
  expect(layout.overflowX).not.toBe("clip");

  await lastCell.scrollIntoViewIfNeeded();
  await expect(lastCell).toBeInViewport();
});
