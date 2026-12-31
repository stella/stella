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
