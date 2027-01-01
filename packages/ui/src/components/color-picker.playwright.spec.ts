import { expect, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/color-picker.fixture.html";

test("a chosen colour closes the picker, and no other colour can be entered", async ({
  page,
}) => {
  await page.goto(fixturePath);
  await expect
    .poll(
      async () =>
        await page.evaluate(
          () => document.documentElement.dataset["colorPickerReady"] ?? "",
        ),
    )
    .toBe("true");

  const trigger = page.locator('[data-slot="color-picker-trigger"]');
  const popup = page.locator('[data-slot="color-picker-popup"]');
  // The caller's named button is the trigger itself, not wrapped in a
  // second, unnamed one.
  await expect(
    page.getByRole("button", { name: "Choose color" }),
  ).toHaveAttribute("data-slot", "color-picker-trigger");
  await expect(trigger.getByRole("button")).toHaveCount(0);
  await trigger.click();
  await expect(popup).toBeVisible();
  await expect(popup.getByRole("button")).toHaveCount(2);
  await expect(popup.getByRole("textbox")).toHaveCount(0);
  await popup.getByRole("button", { name: "Blue" }).click();
  await expect(popup).toBeHidden();
  await expect(page.getByRole("status", { name: "Selected color" })).toHaveText(
    "3B82F6",
  );
});

test("inline custom ink supports keyboard edits and commits only complete hex colours @webkit", async ({
  page,
}) => {
  await page.goto(fixturePath);
  const trigger = page.getByRole("button", { name: "Custom color" });
  await expect(trigger).toHaveCSS("background-image", "none");
  await trigger.press("Enter");
  const area = page.getByRole("slider", { name: "Saturation and brightness" });
  const hue = page.getByRole("slider", { name: "Hue" });
  const selected = page.getByRole("status", { name: "Selected color" });
  await area.press("ArrowDown");
  await expect(selected).not.toHaveText("EF4444");
  const first = await selected.textContent();
  await hue.press("ArrowRight");
  await expect(selected).not.toHaveText(first ?? "");
  const input = page.getByRole("textbox", { name: "Custom hex color" });
  await input.fill("757575");
  const tick = trigger.locator("svg");
  await expect(tick).toHaveCSS("color", "rgb(255, 255, 255)");
  await input.fill("767676");
  await expect(tick).toHaveCSS("color", "rgb(0, 0, 0)");
  await input.fill("#112233");
  await expect(selected).toHaveText("112233");
  await input.fill("abcd");
  await expect(selected).toHaveText("112233");
  await page.keyboard.press("Escape");
  await expect(input).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-pressed", "true");
  await trigger.press("Enter");
  await expect(input).toHaveValue("112233");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Red", exact: true }).click();
  await expect(trigger).toHaveAttribute("aria-pressed", "false");
  await expect(trigger).toHaveCSS("background-color", "rgb(17, 34, 51)");
  await expect(tick).toHaveCount(0);
  await trigger.press("Enter");
  await expect(input).toHaveValue("112233");
});

test("CSS variable swatches contrast with their tick @webkit", async ({
  page,
}) => {
  await page.goto(fixturePath);
  const yellow = page.getByRole("button", { name: "Yellow" });
  await expect(yellow).toBeVisible();
  expect(
    await yellow
      .locator("svg")
      .evaluate((icon) => getComputedStyle(icon).color),
  ).toBe("rgb(0, 0, 0)");
});

test("disabled swatches look disabled", async ({ page }) => {
  await page.goto(fixturePath);
  const disabled = page.getByRole("button", { name: "Disabled" });
  await expect(disabled).toBeDisabled();
  expect(
    await disabled.evaluate((button) => getComputedStyle(button).opacity),
  ).toBe("0.64");
});

test("compact swatches respond to hover and press", async ({ page }) => {
  await page.goto(fixturePath);
  const red = page.getByRole("button", { name: "Red", exact: true });
  const border = async () =>
    await red.evaluate((button) => getComputedStyle(button).borderColor);
  const base = await border();
  await red.hover();
  const hover = await border();
  expect(hover).not.toBe(base);
  await page.mouse.down();
  expect(await border()).not.toBe(hover);
  await page.mouse.up();
});

test("pasted hex accepts whitespace and shorthand without accepting partial edits @webkit", async ({
  page,
}) => {
  await page.goto(fixturePath);
  await page.getByRole("button", { name: "Custom color" }).click();
  const input = page.getByRole("textbox", { name: "Custom hex color" });
  const selected = page.getByRole("status", { name: "Selected color" });
  await input.selectText();
  await input.evaluate((element) => {
    if (element instanceof HTMLInputElement) {
      element.setRangeText("  #abc  ", 0, element.value.length);
      element.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertFromPaste",
          data: "  #abc  ",
        }),
      );
    }
  });
  expect(await selected.textContent()).toBe("AABBCC");
  await input.fill("  123456  ");
  await expect(selected).toHaveText("123456");
  await input.fill("#ab?");
  await expect(selected).toHaveText("123456");
});

test("typing six digits leaves the colour alone at three until committed @webkit", async ({
  page,
}) => {
  await page.goto(fixturePath);
  const button = page.getByRole("button", { name: "Custom color" });
  await button.click();
  const input = page.getByRole("textbox", { name: "Custom hex color" });
  const selected = page.getByRole("status", { name: "Selected color" });
  await input.clear();
  await input.pressSequentially("1A7");
  expect(await selected.textContent()).toBe("EF4444");
  await input.pressSequentially("B5C");
  await expect(selected).toHaveText("1A7B5C");
  await input.fill("abc");
  await input.press("Enter");
  await expect(selected).toHaveText("AABBCC");
  await button.click();
  await input.fill("f93");
  await input.press("Escape");
  await expect(selected).toHaveText("FF9933");
});
