import { expect, type Page, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/arriving-question.fixture.html";

test.use({ isMobile: false, hasTouch: false });

const open = async (page: Page, place: string) => {
  await page.goto(`${fixturePath}?place=${place}`);
  await expect(page.getByTestId("page")).toBeAttached();
};
/** A question appears on its own, while the keys go wherever they go. */
const ask = async (page: Page) => {
  await page.getByTestId("page").dispatchEvent("reset");
};
const allow = (page: Page, question: number) =>
  page.getByRole("button", { name: `Allow ${question}` });
const allowed = (page: Page) => page.locator("output");

for (const place of ["input", "textarea", "editor", "shadow", "frame"]) {
  test(`typing in the ${place} goes on when questions appear @webkit`, async ({
    page,
  }) => {
    await open(page, place);
    const scope = place === "frame" ? page.frameLocator("iframe") : page;
    const field = scope.getByRole("textbox", { name: "Message" });
    await field.click();
    await page.keyboard.type("one");
    for (const question of [1, 2]) {
      await ask(page);
      await expect(allow(page, question)).toBeVisible();
      await page.keyboard.type(" two");
      await page.keyboard.press("Enter");
      await page.keyboard.type("x");
      await expect(field).toBeFocused();
      await expect(allowed(page)).toBeEmpty();
    }
    const written =
      place === "editor" ? await field.textContent() : await field.inputValue();
    // A one-line field drops the line break.
    expect(written?.replaceAll(/\n+/gu, "")).toBe("one twox twox");
  });
}

test("a running dictation keeps the focus on its own controls @webkit", async ({
  page,
}) => {
  await open(page, "speech");
  await page.getByRole("button", { name: "Stop" }).focus();
  await ask(page);
  await expect(allow(page, 1)).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toBeFocused();
});

test("a question behind an open dialog leaves the focus in it @webkit", async ({
  page,
}) => {
  await open(page, "dialog");
  const cancel = page.getByRole("button", { name: "Cancel" });
  await cancel.focus();
  await ask(page);
  // The dialog hides the page behind it from assistive technology.
  await expect(page.getByText("Allow 1")).toBeVisible();
  await expect(cancel).toBeFocused();
});

test("otherwise the question takes the focus, once @webkit", async ({
  page,
}) => {
  await open(page, "button");
  await ask(page);
  await expect(allow(page, 1)).toBeFocused();
  // The person moves on; a redraw of the question does not call them back.
  await page.getByRole("button", { name: "Send" }).focus();
  await page.getByTestId("page").dispatchEvent("dragend");
  await expect(page.getByTestId("ticks")).toHaveText("1");
  await expect(page.getByRole("button", { name: "Send" })).toBeFocused();
  await allow(page, 1).focus();
  await page.keyboard.press("Enter");
  await expect(allowed(page)).toHaveText("1");
  await ask(page);
  await expect(allow(page, 2)).toBeFocused();
});

test("a word being composed is finished in its field", async ({ page }) => {
  await open(page, "editor");
  const field = page.getByRole("textbox", { name: "Message" });
  await field.click();
  const keys = await page.context().newCDPSession(page);
  await keys.send("Input.imeSetComposition", {
    selectionEnd: 2,
    selectionStart: 2,
    text: "にほ",
  });
  await ask(page);
  await expect(allow(page, 1)).toBeVisible();
  await keys.send("Input.insertText", { text: "日本" });
  await expect(field).toBeFocused();
  await expect(field).toHaveText("日本");
  await expect(allowed(page)).toBeEmpty();
});
