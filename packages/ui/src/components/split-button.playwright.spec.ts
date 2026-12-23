import { expect, type Page, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/split-button.fixture.html";
const primaryName = "Create document";
const menuName = "More document actions";

test.use({
  viewport: { width: 1280, height: 800 },
  isMobile: false,
  hasTouch: false,
  deviceScaleFactor: 1,
});

const openFixture = async (page: Page, query = "") => {
  await page.goto(`${fixturePath}${query}`);
  await expect(page.getByRole("button", { name: primaryName })).toBeVisible();
};

test("shared button press transitions respect reduced motion", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openFixture(page);
  for (const name of [primaryName, menuName]) {
    await expect(page.getByRole("button", { name })).toHaveCSS(
      "transition-duration",
      "0.15s",
    );
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const name of [primaryName, menuName]) {
    const button = page.getByRole("button", { name });
    await expect(button).toHaveCSS("transition-duration", "0s");
    await button.hover();
    await page.mouse.down();
    await expect(button).toHaveCSS("scale", "none");
    await page.mouse.up();
  }
});

test("tabs to each action separately in document order", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("button", { name: "Before", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: primaryName })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: menuName })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "After", exact: true }),
  ).toBeFocused();
});

for (const key of ["ArrowDown", "Enter", "Space"] as const) {
  test(`opens the menu with ${key} on the chevron`, async ({ page }) => {
    await openFixture(page);
    const trigger = page.getByRole("button", { name: menuName });
    await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.focus();
    await page.keyboard.press(key);
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByRole("menuitem", { name: "Create from template" }),
    ).toBeFocused();
    await expect(page.getByLabel("Primary actions")).toHaveAttribute(
      "data-count",
      "0",
    );
    await expect(page.getByLabel("Menu state")).toHaveText("open");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
}

test("primary activation only runs the primary action", async ({ page }) => {
  await openFixture(page);
  const primary = page.getByRole("button", { name: primaryName });
  await primary.click();
  await primary.press("Enter");
  await primary.press("Space");
  await expect(page.getByLabel("Primary actions")).toHaveAttribute(
    "data-count",
    "3",
  );
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(page.getByLabel("Menu state")).toHaveText("closed");
  await expect(page.getByLabel("Menu actions")).toHaveAttribute(
    "data-count",
    "0",
  );
  await page.getByRole("button", { name: menuName }).click();
  await page.getByRole("menuitem", { name: "Create from template" }).click();
  await expect(page.getByLabel("Menu actions")).toHaveAttribute(
    "data-count",
    "1",
  );
  await expect(page.getByLabel("Primary actions")).toHaveAttribute(
    "data-count",
    "3",
  );
});

test("disabled primary leaves the menu available", async ({ page }) => {
  await openFixture(page, "?disabled=primary");
  const primary = page.getByRole("button", { name: primaryName });
  await expect(primary).toBeDisabled();
  await primary.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await expect(page.getByLabel("Primary actions")).toHaveAttribute(
    "data-count",
    "0",
  );
  const trigger = page.getByRole("button", { name: menuName });
  await expect(trigger).toBeEnabled();
  await trigger.click();
  await page.getByRole("menuitem", { name: "Create from template" }).click();
  await expect(page.getByLabel("Menu actions")).toHaveAttribute(
    "data-count",
    "1",
  );
  await expect(page.getByLabel("Primary actions")).toHaveAttribute(
    "data-count",
    "0",
  );
});

test("disabled menu leaves the primary action available", async ({ page }) => {
  await openFixture(page, "?disabled=menu");
  await expect(page.getByRole("button", { name: menuName })).toBeDisabled();
  const primary = page.getByRole("button", { name: primaryName });
  await expect(primary).toBeEnabled();
  await primary.click();
  await expect(page.getByLabel("Primary actions")).toHaveAttribute(
    "data-count",
    "1",
  );
  await expect(page.getByRole("menu")).toBeHidden();
});

for (const surface of ["menu", "popover"] as const) {
  test(`preserves descriptions on both ${surface} actions`, async ({
    page,
  }) => {
    await openFixture(page, `?surface=${surface}`);
    await expect(
      page.getByRole("button", { name: primaryName }),
    ).toHaveAccessibleDescription("Creates a blank document");
    await expect(
      page.getByRole("button", { name: menuName }),
    ).toHaveAccessibleDescription("Additional document actions");
  });
}

for (const key of ["Enter", "Space"] as const) {
  test(`opens a form popover with ${key} and keeps native keyboard navigation`, async ({
    page,
  }) => {
    await openFixture(page, "?surface=popover");
    const trigger = page.getByRole("button", { name: menuName });
    await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.focus();
    await page.keyboard.press(key);
    const dialog = page.getByRole("dialog", { name: "Document question" });
    await expect(dialog).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(
      dialog.getByRole("button", { name: "Use a preset" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    const question = dialog.getByRole("textbox", { name: "Question" });
    await expect(question).toBeFocused();
    await question.fill("Explain this document");
    await page.keyboard.press("Tab");
    const submit = dialog.getByRole("button", { name: "Submit question" });
    await expect(submit).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Menu actions")).toHaveAttribute(
      "data-count",
      "1",
    );
    await expect(page.getByLabel("Primary actions")).toHaveAttribute(
      "data-count",
      "0",
    );
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(question).toBeFocused();
    await expect(question).toHaveValue("Explain this document");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByLabel("Menu state")).toHaveText("closed");
  });
}

test.describe("on a coarse pointer", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  for (const size of ["sm", "md"] as const) {
    test(`keeps the ${size} chevron a slim full-height column`, async ({
      page,
    }) => {
      await openFixture(page, `?size=${size}&content=icon`);
      expect(
        await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
      ).toBe(true);
      const primaryBox = await page
        .getByRole("button", { name: primaryName })
        .boundingBox();
      const triggerBox = await page
        .getByRole("button", { name: menuName })
        .boundingBox();
      if (!primaryBox || !triggerBox) {
        throw new Error("Split button actions must have visible bounds");
      }
      expect(primaryBox.width).toBeGreaterThanOrEqual(44);
      expect(primaryBox.height).toBeGreaterThanOrEqual(44);
      expect(triggerBox.height).toBe(primaryBox.height);
      expect(triggerBox.width).toBe(24);
      // The primary glyph sits beside the chevron, not across a gap.
      const primaryGlyph = await page
        .getByRole("button", { name: primaryName })
        .locator("svg")
        .boundingBox();
      const chevronGlyph = await page
        .getByRole("button", { name: menuName })
        .locator("svg")
        .boundingBox();
      if (!primaryGlyph || !chevronGlyph) {
        throw new Error("Both split button glyphs must have visible bounds");
      }
      expect(
        chevronGlyph.x - (primaryGlyph.x + primaryGlyph.width),
      ).toBeLessThanOrEqual(12);
    });
  }
});

for (const size of ["sm", "md"] as const) {
  for (const dir of ["ltr", "rtl"] as const) {
    test(`keeps both ${size} actions joined in ${dir}`, async ({ page }) => {
      await openFixture(page, `?size=${size}&dir=${dir}`);
      const primary = page.getByRole("button", { name: primaryName });
      const trigger = page.getByRole("button", { name: menuName });
      const primaryBox = await primary.boundingBox();
      const triggerBox = await trigger.boundingBox();
      if (!primaryBox || !triggerBox) {
        throw new Error("Split button actions must have visible bounds");
      }
      expect(primaryBox.y).toBe(triggerBox.y);
      expect(primaryBox.height).toBe(triggerBox.height);
      expect(triggerBox.width).toBe(size === "sm" ? 14 : 16);
      const gap =
        dir === "rtl"
          ? primaryBox.x - triggerBox.x - triggerBox.width
          : triggerBox.x - primaryBox.x - primaryBox.width;
      expect(Math.abs(gap)).toBeLessThanOrEqual(1);
      const primaryIcon = primary.locator("svg");
      const chevron = trigger.locator("svg");
      const primaryIconBox = await primaryIcon.boundingBox();
      const chevronBox = await chevron.boundingBox();
      if (!primaryIconBox || !chevronBox) {
        throw new Error("Both split button glyphs must have visible bounds");
      }
      const ratio = chevronBox.width / primaryIconBox.width;
      expect(ratio).toBeGreaterThanOrEqual(0.72);
      expect(ratio).toBeLessThanOrEqual(0.75);
      await expect(chevron).toHaveAttribute("stroke-width", "1.5");
      await trigger.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expect(page.getByLabel("Primary actions")).toHaveAttribute(
        "data-count",
        "0",
      );
    });
  }
}

test("uses visible text as the primary name when no icon label is supplied", async ({
  page,
}) => {
  await openFixture(page, "?label=content");
  const primary = page.getByRole("button", { name: primaryName, exact: true });
  await expect(primary).toHaveText(primaryName);
  await expect(primary).not.toHaveAttribute("aria-label");
  await primary.click();
  await expect(page.getByLabel("Primary actions")).toHaveAttribute(
    "data-count",
    "1",
  );
  await expect(page.getByRole("menu")).toBeHidden();
});

const tooltips = (page: Page) => page.locator('[data-slot="tooltip-popup"]');

const CLOSINGS = [
  {
    closing: "Escape in the menu",
    query: "",
    popup: "menu",
    close: async (page: Page) => await page.keyboard.press("Escape"),
  },
  {
    closing: "choosing a menu item by keyboard",
    query: "",
    popup: "menu",
    close: async (page: Page) => await page.keyboard.press("Enter"),
  },
  {
    closing: "Escape in the popover",
    query: "?surface=popover",
    popup: "dialog",
    close: async (page: Page) => await page.keyboard.press("Escape"),
  },
] as const;

for (const { closing, query, popup, close } of CLOSINGS) {
  test(
    `${closing} returns the focus without the trigger's tooltip`,
    { tag: "@webkit" },
    async ({ page }) => {
      await openFixture(page, query);
      const trigger = page.getByRole("button", { name: menuName });
      await trigger.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole(popup)).toBeVisible();
      await expect(trigger).not.toBeFocused();
      await close(page);
      await expect(page.getByRole(popup)).toHaveCount(0);
      await expect(trigger).toBeFocused();
      // Only a visible focus opens a tooltip, so without one the next line
      // would hold for another reason.
      expect(
        await trigger.evaluate((node) => node.matches(":focus-visible")),
      ).toBe(true);
      await expect(tooltips(page)).toHaveCount(0);

      // An open tooltip keeps Escape from the page; this one gets there.
      await page.evaluate(() => {
        window.addEventListener("keydown", ({ key }) => {
          document.documentElement.dataset["heard"] = key;
        });
      });
      await page.keyboard.press("Escape");
      await expect(page.locator("html")).toHaveAttribute(
        "data-heard",
        "Escape",
      );

      await trigger.hover();
      await expect(tooltips(page)).toHaveText(menuName);
    },
  );
}

test("the chevron names itself when the reader tabs to it, also after its menu", async ({
  page,
}) => {
  await openFixture(page);
  const trigger = page.getByRole("button", { name: menuName });
  const tabToTrigger = async () => {
    await page.getByRole("button", { name: primaryName }).focus();
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await expect(tooltips(page)).toHaveText(menuName);
  };
  await tabToTrigger();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(tooltips(page)).toHaveCount(0);
  await tabToTrigger();
});
