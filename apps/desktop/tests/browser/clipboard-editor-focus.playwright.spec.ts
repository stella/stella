import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { DEFAULT_CLIPBOARD_GROUP_COLOR } from "../../src/clipboard/clipboard-style";
import {
  CLIPBOARD_EDITOR_CLOSE_EVENT,
  isClipboardEditorContext,
} from "../../src/clipboard/clipboard-types";
import type { ClipboardEditorContext } from "../../src/clipboard/clipboard-types";
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { CLIPBOARD_SETTINGS } from "./fixtures/desktop-window-snapshots";
import { emitTauriEvent, installTauriIpc, tauriInvocations } from "./tauri-ipc";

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
  native: "answers" | "groupNeverAnswers" | "createsGroup" = "answers",
) => {
  expect(isClipboardEditorContext(context)).toBe(true);
  await installTauriIpc(page, {
    windowLabel: "clipboard-editor",
    unhandled: "resolveUndefined",
    arg: { editorContext: context, native, settings: CLIPBOARD_SETTINGS },
    handlers: ({ editorContext, native: answers, settings }) => ({
      clipboard_create_group: async () => {
        if (answers === "createsGroup") {
          return {
            ...settings,
            groups: [
              ...editorContext.groups,
              { id: "lease", name: "Lease", color: "#3b82f6" },
            ],
          };
        }
        if (answers === "groupNeverAnswers") {
          await Promise.withResolvers<never>().promise;
        }
        return null;
      },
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

/** Types `text` with the keyboard and expects it at the caret's old place,
 *  after the first word and what was `typed` there before. */
const expectTypingAfterFirstWord = async (
  page: Page,
  text: string,
  typed = "",
) => {
  const body = page.getByRole("textbox", { name: "Clip text" });
  await expect(body).toBeFocused();
  await page.keyboard.type(text);
  await expect(body).toHaveText(`Quarterly${typed}${text} memo body`);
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
  await page.keyboard.down("Enter");
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toBeHidden();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expectTypingAfterFirstWord(page, "!");
});

test("holding Enter through group creation leaves the restored clip name unsaved", async ({
  page,
}) => {
  await openEditor(page, EDITOR_CONTEXT, "createsGroup");
  const name = page.getByRole("textbox", { name: en.clipboard.clipName });
  await name.fill("Unfinished name");
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: en.clipboard.newGroupOption }).click();
  await page
    .getByRole("textbox", { name: en.clipboard.groupName })
    .fill("Lease");
  await page.keyboard.down("Enter");
  await expect(name).toBeFocused();
  await expect(page.getByRole("combobox")).toContainText("Lease");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(name).toHaveValue("Unfinished name");
  const writes = async () =>
    (await tauriInvocations(page))
      .map((call) => call.command)
      .filter((command) =>
        [
          "clipboard_create_group",
          "clipboard_save_editor_item",
          "clipboard_close_editor",
        ].includes(command),
      );
  expect(await writes()).toEqual(["clipboard_create_group"]);
  await page.keyboard.press("Enter");
  await expect.poll(writes).toContain("clipboard_save_editor_item");
});

test("a failed new group returns focus to the name and keeps the draft", async ({
  page,
}) => {
  await openEditor(page);
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: en.clipboard.newGroupOption }).click();
  const field = page.getByRole("textbox", { name: en.clipboard.groupName });
  await field.fill("Lease");
  await field.fill("x".repeat(65));
  await field.press("Enter");
  await expect(
    page.getByRole("button", { name: en.clipboard.createGroupAction }),
  ).toBeDisabled();
  expect(
    (await tauriInvocations(page)).filter(
      (call) => call.command === "clipboard_create_group",
    ),
  ).toHaveLength(0);
  await field.fill("Lease");
  await field.press("Enter");
  await expect(page.getByText(en.clipboard.errorUpdateHistory)).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Lease");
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

const closeRequests = async (page: Page) =>
  (await tauriInvocations(page)).filter(
    ({ command }) => command === "clipboard_close_editor",
  ).length;

const CLOSE = {
  "the Escape key": async (page: Page) => await page.keyboard.press("Escape"),
  "the window's own close": async (page: Page) =>
    await emitTauriEvent(page, CLIPBOARD_EDITOR_CLOSE_EVENT, null),
} as const;

for (const [name, close] of Object.entries(CLOSE)) {
  test(`${name} asks before dropping an edited clip`, async ({ page }) => {
    await openEditor(page);
    await placeCaretAfterFirstWord(page);
    await page.keyboard.type("!");
    await close(page);
    const question = page.getByRole("alertdialog", {
      name: en.clipboard.unsavedTitle,
    });
    await expect(question).toBeVisible();
    expect(await closeRequests(page)).toBe(0);

    await question
      .getByRole("button", { name: en.clipboard.keepEditing })
      .click();
    await expect(question).toBeHidden();
    await page.keyboard.type("?");
    await expect(page.getByRole("textbox", { name: "Clip text" })).toHaveText(
      "Quarterly!? memo body",
    );

    await close(page);
    await question
      .getByRole("button", { name: en.transcribe.history.discardChanges })
      .click();
    await expect.poll(async () => await closeRequests(page)).toBe(1);
  });
}

test("an open question keeps the save shortcut from saving", async ({
  page,
}) => {
  await openEditor(page);
  await placeCaretAfterFirstWord(page);
  await page.keyboard.type("!");
  const saves = async () =>
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "clipboard_save_editor_item",
    ).length;
  const pressSaveShortcut = async () => {
    await page.evaluate(() => {
      for (const modifier of ["ctrlKey", "metaKey"]) {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", [modifier]: true }),
        );
      }
    });
  };
  await emitTauriEvent(page, CLIPBOARD_EDITOR_CLOSE_EVENT, null);
  const question = page.getByRole("alertdialog", {
    name: en.clipboard.unsavedTitle,
  });
  await expect(question).toBeVisible();
  await pressSaveShortcut();
  expect(await saves()).toBe(0);

  await question
    .getByRole("button", { name: en.clipboard.keepEditing })
    .click();
  await expect(question).toBeHidden();
  await pressSaveShortcut();
  await expect.poll(saves).toBeGreaterThan(0);
});

test("a close asks about typed text while a new group is on its way", async ({
  page,
}) => {
  await openEditor(page, EDITOR_CONTEXT, "groupNeverAnswers");
  await placeCaretAfterFirstWord(page);
  await page.keyboard.type("!");
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "New group…" }).click();
  const form = page.getByRole("group", { name: "New group" });
  await form.getByRole("textbox").fill("Lease");
  await form.getByRole("button", { name: en.clipboard.create }).click();
  await expect
    .poll(async () =>
      (await tauriInvocations(page)).some(
        ({ command }) => command === "clipboard_create_group",
      ),
    )
    .toBe(true);
  await emitTauriEvent(page, CLIPBOARD_EDITOR_CLOSE_EVENT, null);
  await expect(
    page.getByRole("alertdialog", { name: en.clipboard.unsavedTitle }),
  ).toBeVisible();
  expect(await closeRequests(page)).toBe(0);
});

test("dropping an edited clip for another one opens that one", async ({
  page,
}) => {
  await openEditor(page);
  await placeCaretAfterFirstWord(page);
  await page.keyboard.type("!");
  const question = page.getByRole("alertdialog", {
    name: en.clipboard.unsavedTitle,
  });
  const openedClips = async () =>
    (await tauriInvocations(page)).flatMap(({ args, command }) =>
      command === "clipboard_open_editor" ? [args["id"]] : [],
    );
  await emitTauriEvent(page, CLIPBOARD_EDITOR_CLOSE_EVENT, "clip-2");
  await question
    .getByRole("button", { name: en.clipboard.keepEditing })
    .click();
  await expect(question).toBeHidden();
  expect(await openedClips()).toEqual([]);

  await emitTauriEvent(page, CLIPBOARD_EDITOR_CLOSE_EVENT, "clip-2");
  await question
    .getByRole("button", { name: en.transcribe.history.discardChanges })
    .click();
  await expect.poll(openedClips).toEqual(["clip-2"]);
  expect(await closeRequests(page)).toBe(0);
});

test("the caret returns to its place when the browser reports nothing about it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const silence = (event: Event) => {
      if (
        event.type === "selectionchange" ||
        (event.target instanceof HTMLElement &&
          "clipTextField" in event.target.dataset)
      ) {
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("selectionchange", silence, { capture: true });
    window.addEventListener("focusout", silence, { capture: true });
  });
  await openEditor(page);
  await placeCaretAfterFirstWord(page);
  await page.keyboard.type("!");
  await emitTauriEvent(page, CLIPBOARD_EDITOR_CLOSE_EVENT, null);
  const question = page.getByRole("alertdialog", {
    name: en.clipboard.unsavedTitle,
  });
  await question
    .getByRole("button", { name: en.clipboard.keepEditing })
    .click();
  await expect(question).toBeHidden();
  await expectTypingAfterFirstWord(page, "?", "!");
});

test("an untouched clip closes without a question", async ({ page }) => {
  await openEditor(page);
  await expect(page.getByRole("textbox", { name: "Clip text" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect.poll(async () => await closeRequests(page)).toBe(1);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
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
