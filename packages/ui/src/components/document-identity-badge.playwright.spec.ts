import { expect, test } from "@playwright/test";

for (const locale of ["en", "ar"] as const) {
  test(`document identity follows available width and keeps rail chips inside their slots (${locale})`, async ({
    page,
  }) => {
    await page.goto(
      `/src/components/fixtures/document-identity.fixture.html?lang=${locale}`,
      { waitUntil: "domcontentloaded" },
    );
    const narrow = page.getByTestId("narrow");
    await expect(narrow.getByText("172/26", { exact: true })).toBeVisible();
    await expect(narrow.getByText("172/2026", { exact: true })).toBeHidden();
    for (const slot of ["room", "wide"]) {
      const row = page.getByTestId(slot);
      await expect(row.getByText("172/2026", { exact: true })).toBeVisible();
      await expect(row.getByText("172/26", { exact: true })).toBeHidden();
    }
    const rail = page.getByTestId("rail");
    await expect(rail).toHaveAttribute("data-slot", "inspector-rail");
    await expect(rail).toHaveCSS("width", "48px");
    const tabs = rail.getByRole("button");
    await expect(tabs).toHaveCount(5);
    await expect(
      tabs.nth(0).getByText("172/26", { exact: true }),
    ).toBeVisible();
    await expect(
      tabs.nth(1).getByText("12345/01", { exact: true }),
    ).toBeVisible();
    const decision = rail.getByRole("button", { name: "ÚOHS-R0159/2026/VZ" });
    await expect(decision.getByText("ÚOHS")).toBeVisible();
    await expect(decision.getByText("R0159/26")).toBeVisible();
    await expect(
      tabs.nth(2).getByText("SCOTUS", { exact: true }),
    ).toBeVisible();
    await expect(tabs.nth(3).getByText("ÚS", { exact: true })).toBeVisible();
    for (const tab of await tabs.all()) {
      const bounds = await tab.evaluate((button) => {
        const slot = button.getBoundingClientRect();
        const mark = button
          .querySelector('[data-slot="document-identity-badge"]')
          ?.getBoundingClientRect();
        const glyphs = [
          ...button.querySelectorAll('bdi, [data-slot="court-badge"]'),
        ]
          .filter((element) => element.getClientRects().length > 0)
          .map((text) => {
            const range = document.createRange();
            range.selectNodeContents(text);
            const rect = range.getBoundingClientRect();
            return { start: rect.left, end: rect.right };
          });
        return {
          glyphs,
          slot: { start: slot.left, end: slot.right },
          mark:
            mark === undefined ? null : { start: mark.left, end: mark.right },
        };
      });
      expect(bounds.mark).not.toBeNull();
      expect(bounds.mark?.start).toBeGreaterThanOrEqual(bounds.slot.start);
      expect(bounds.mark?.end).toBeLessThanOrEqual(bounds.slot.end);
      expect(bounds.glyphs.length).toBeGreaterThan(0);
      for (const glyph of bounds.glyphs) {
        expect(glyph.start).toBeGreaterThanOrEqual(bounds.slot.start);
        expect(glyph.end).toBeLessThanOrEqual(bounds.slot.end);
      }
    }
    await narrow.locator('[data-slot="tooltip-trigger"]').hover();
    const tooltip = page.locator('[data-slot="tooltip-popup"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText(
      locale === "ar"
        ? "172/2026 Sb., قانون السجلات العامة"
        : "172/2026 Sb., zákon o veřejných listinách",
    );
  });
}
