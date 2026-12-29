import { expect, type Page, test } from "@playwright/test";

const path = "/src/components/fixtures/decision-bar.fixture.html";
test.use({ viewport: { width: 1280, height: 820 } });
const resize = async (page: Page, width: number) =>
  await page.getByTestId("panel").evaluate((panel, w) => {
    panel.style.width = `${w}px`;
  }, width);

for (const rtl of [false, true]) {
  test(`@webkit focus, form and reading order survive a narrow panel, rtl=${rtl}`, async ({
    page,
  }) => {
    await page.goto(rtl ? `${path}?rtl` : path);
    const form = page.locator("form");
    const buttons = form.getByRole("button");
    const main = buttons.last();
    const [remove, cancel, save] = rtl
      ? ["حذف", "إلغاء", "حفظ"]
      : ["Delete", "Cancel", "Save"];
    await expect(buttons).toHaveText([remove, cancel, save]);
    const positions = await buttons.evaluateAll((elements) =>
      elements.map((el) => el.getBoundingClientRect().x),
    );
    expect(
      rtl
        ? positions.toSorted((a, b) => b - a)
        : positions.toSorted((a, b) => a - b),
    ).toEqual(positions);
    await main.focus();
    const footer = page.locator(
      "[data-slot=dialog-footer] [data-slot=decision-bar]",
    );
    await resize(page, 130);
    await expect(footer).toHaveAttribute("data-layout", "stack");
    await expect(buttons).toHaveText([save, cancel, remove]);
    await expect(buttons.first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(buttons.nth(1)).toBeFocused();
    await resize(page, 600);
    await expect(footer).toHaveAttribute("data-layout", "row");
    await expect(buttons).toHaveText([remove, cancel, save]);
    await expect(buttons.nth(1)).toBeFocused();
    await main.click();
    await expect(form.locator("output")).toHaveText("Saved");
  });
}

test("conditional choices, a growing label and text zoom remeasure the live controls", async ({
  page,
}) => {
  await page.goto(path);
  await resize(page, 340);
  const bar = page.locator("form [data-slot=decision-bar]");
  await expect(bar).toHaveAttribute("data-layout", "row");
  await page.getByLabel("Extra").check();
  await expect(bar.getByRole("button")).toHaveCount(4);
  await page.getByLabel("Busy").check();
  await expect(bar).toHaveAttribute("data-layout", "stack");
  await expect(bar.getByRole("button").first()).toHaveText(/Saving/u);
  await page.getByLabel("Busy").uncheck();
  await page.getByLabel("Extra").uncheck();
  await expect(bar).toHaveAttribute("data-layout", "row");
  await page.locator("html").evaluate((el) => {
    el.style.fontSize = "200%";
  });
  await expect(bar).toHaveAttribute("data-layout", "stack");
});

test("phone footers stack and short inline reviews fit, including Delete as main", async ({
  page,
}) => {
  await page.goto(path);
  const review = page.locator("[data-slot=review-decision-actions]");
  await expect(review.getByRole("button")).toHaveText(["Undo", "Accept"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(review.getByRole("button")).toHaveText(["Undo", "Accept"]);
  for (const [slot, labels] of [
    ["dialog-footer", ["Save", "Cancel"]],
    ["alert-dialog-footer", ["Delete", "Cancel"]],
    ["sheet-footer", ["Continue", "Back"]],
  ] as const) {
    await expect(
      page.locator(`[data-slot=${slot}]`).getByRole("button"),
    ).toHaveText([...labels]);
    const bar = page.locator(`[data-slot=${slot}] [data-slot=decision-bar]`);
    await expect(bar).toHaveAttribute("data-layout", "stack");
    expect(
      await bar.evaluate((el) =>
        [...el.querySelectorAll("button")].every(
          (button) => button.offsetWidth === el.clientWidth,
        ),
      ),
    ).toBe(true);
  }
});

test("an earlier conditional footer action cannot take the focus from Cancel", async ({
  page,
}) => {
  await page.goto(path);
  const footer = page.locator("[data-slot=dialog-footer]");
  const cancel = footer.getByRole("button", { name: "Cancel" });
  await cancel.focus();
  await page.getByLabel("Extra").evaluate((node) => {
    if (node instanceof HTMLInputElement) {
      node.click();
    }
  });
  await expect(footer.getByRole("button")).toHaveText([
    "Reload",
    "Cancel",
    "Save",
  ]);
  await expect(cancel).toBeFocused();
  const save = footer.getByRole("button", { name: "Save" });
  await save.focus();
  await page.getByLabel("Busy").evaluate((node) => {
    if (node instanceof HTMLInputElement) {
      node.click();
    }
  });
  await expect(footer.getByRole("button", { name: "Publish" })).toBeVisible();
  await expect(save).toBeFocused();
});
