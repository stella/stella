import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 760, height: 520 } });
for (const dir of ["ltr", "rtl"]) {
  test(`@webkit separate targets for overlapping minutes and stable clicks in ${dir}`, async ({
    page,
  }) => {
    await page.goto(
      "/src/calendar/fixtures/day-calendar-timeline.fixture.html",
    );
    await page.evaluate((direction) => {
      document.documentElement.dir = direction;
    }, dir);
    const call = page.getByRole("button", { name: "Call" });
    const saved = page.getByRole("button", { name: "Saved" });
    await expect(call).toBeVisible();
    const a = await call.boundingBox();
    const b = await saved.boundingBox();
    if (!a || !b) {
      throw new Error("Missing timeline blocks");
    }
    expect(a.width).toBeGreaterThanOrEqual(55);
    expect(a.y + a.height).toBeLessThanOrEqual(b.y);
    const x = a.x + a.width / 2;
    const y = a.y + a.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 1, y);
    await page.mouse.up();
    await expect(page.locator("output")).toHaveText("call");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.locator("output")).toHaveText("call");
    await call.press("ArrowRight");
    await expect(page.locator("output")).toHaveText("call 546 547");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 24);
    await page.mouse.up();
    await expect(page.locator("output")).toHaveText("call 546 547");
    await saved.click();
    await expect(page.locator("output")).toHaveText("saved");
  });
}

test("an offscreen move keeps keyboard focus for the return move", async ({
  page,
}) => {
  await page.goto(
    "/src/calendar/fixtures/day-calendar-timeline.fixture.html?zoom",
  );
  const call = page.getByRole("button", { name: "Call" });
  await call.press("ArrowLeft");
  await expect(page.locator("output")).toHaveText("call 536 537");
  await expect(call).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("output")).toHaveText("call 541 542");
});
