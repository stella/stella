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
