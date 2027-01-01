import { expect, type Page, test } from "@playwright/test";

const path = "/src/components/fixtures/decision-bar.fixture.html";
test.use({ viewport: { width: 1280, height: 820 } });
const resize = async (page: Page, width: number) =>
  await page.getByTestId("panel").evaluate((panel, w) => {
    panel.style.width = `${w}px`;
  }, width);
// WebKit on a Mac passes over buttons with Tab alone.
const nextButtonKey = (browserName: string) =>
  browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";

for (const rtl of [false, true]) {
  test(`@webkit focus, form and reading order survive a narrow panel, rtl=${rtl}`, async ({
    browserName,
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
    await page.keyboard.press(nextButtonKey(browserName));
    await expect(buttons.nth(1)).toBeFocused();
    await resize(page, 600);
    await expect(footer).toHaveAttribute("data-layout", "row");
    await expect(buttons).toHaveText([remove, cancel, save]);
    await expect(buttons.nth(1)).toBeFocused();
    await main.click();
    await expect(form.locator("output")).toHaveText("Saved");
  });
}

for (const { touch, ...screen } of [
  { width: 390, height: 844, touch: true },
  { width: 390, height: 420, touch: true },
  { width: 1280, height: 600, touch: false },
]) {
  test.describe(`a long confirmation at ${screen.width}x${screen.height}`, () => {
    test.use({ hasTouch: touch, isMobile: touch, viewport: screen });

    for (const kind of ["Simple", "Typed"] as const) {
      test(`@webkit scrolls above its buttons and says why it failed, ${kind}`, async ({
        page,
      }) => {
        await page.goto(`${path}?long`);
        await page.getByRole("button", { name: kind, exact: true }).click();
        const dialog = page.getByRole("alertdialog");
        const heading = dialog.getByRole("heading");
        const cancel = dialog.getByRole("button", { name: "Cancel" });
        const remove = dialog.getByRole("button", { name: "Delete" });
        const field = dialog.getByRole("textbox");
        // It opens where the reading starts: a field further down waits.
        await expect(
          kind === "Simple" && !touch ? cancel : dialog,
        ).toBeFocused();
        await expect(cancel).toBeInViewport({ ratio: 1 });
        await expect(heading).toBeInViewport();
        for (const part of [
          dialog.getByText("Line 40", { exact: true }),
          ...(kind === "Typed" ? [field] : []),
          heading,
        ]) {
          await part.scrollIntoViewIfNeeded();
          await expect(part).toBeInViewport();
          await expect(cancel).toBeInViewport({ ratio: 1 });
          await expect(remove).toBeInViewport({ ratio: 1 });
        }
        if (kind === "Typed") {
          await field.fill("Lease");
        }
        await remove.click();
        await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 1 });
        await expect(cancel).toBeInViewport({ ratio: 1 });
        await cancel.click();
        await expect(dialog).toBeHidden();
      });
    }
  });
}

test("@webkit the field a person types in stays in view when the window gets lower", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${path}?long`);
  await page.getByRole("button", { name: "Typed", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  const field = dialog.getByRole("textbox");
  await field.fill("Lea");
  await page.setViewportSize({ width: 390, height: 420 });
  await expect(field).toBeInViewport({ ratio: 1 });
  await expect(dialog.locator("label")).toBeInViewport({ ratio: 1 });
  await expect(field).toBeFocused();
});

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

test("@webkit measuring again leaves a scrolled page where it was", async ({
  page,
}) => {
  await page.goto(path);
  await resize(page, 130);
  const panel = page.getByTestId("panel");
  const bar = panel.locator("form [data-slot=decision-bar]");
  await expect(bar).toHaveAttribute("data-layout", "stack");
  const stackedHeight = await bar.evaluate((el) => el.clientHeight);
  await panel.evaluate((el) => {
    el.style.height = `${el.scrollHeight - 40}px`;
    el.style.overflowY = "auto";
  });
  const offset = async () => await panel.evaluate((el) => el.scrollTop);
  const end = await panel.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  expect(end).toBeGreaterThan(20);
  for (const [from, width] of [
    [end, 128],
    [end - 10, 130],
  ] as const) {
    await panel.evaluate((el, top) => {
      el.scrollTop = top;
    }, from);
    await resize(page, width);
    // The bar measures in the frame after the resize.
    await page.evaluate(
      async () =>
        await new Promise((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(resolve);
          });
        }),
    );
    expect(await offset()).toBe(from);
  }
  // The held height is gone: the bar gets lower and higher again.
  await resize(page, 600);
  await expect(bar).toHaveAttribute("data-layout", "row");
  expect(await bar.evaluate((el) => el.clientHeight)).toBeLessThan(
    stackedHeight,
  );
  await resize(page, 130);
  await expect(bar).toHaveAttribute("data-layout", "stack");
  expect(await bar.evaluate((el) => el.clientHeight)).toBe(stackedHeight);
  await expect(bar).toHaveJSProperty("style.minHeight", "");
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
          (button) => button.getBoundingClientRect().width === el.clientWidth,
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

// Use a resizable layout viewport for the wide-to-narrow transition.
// The phone case below starts with the mobile viewport before navigation.
test.describe("resizing an open page", () => {
  test.use({ isMobile: false });
  test("@webkit a footer keeps the separate action at the start without styling a popup", async ({
    page,
  }) => {
    await page.goto(`${path}?popup`);
    const footer = page.locator("[data-slot=dialog-footer]").first();
    const buttons = footer.getByRole("button");
    await expect(buttons).toHaveText(["Reset", "Preview", "Apply"]);
    await expect(
      page
        .locator("[data-slot=dialog-footer]")
        .last()
        .getByRole("button", { name: "Cancel" }),
    ).toHaveClass(/border-input/u);
    const gap = await buttons.evaluateAll(([start, other]) =>
      start && other
        ? other.getBoundingClientRect().left -
          start.getBoundingClientRect().right
        : 0,
    );
    expect(gap).toBeGreaterThan(20);
    await footer.getByRole("button", { name: "Preview" }).click();
    const inside = page.getByRole("button", { name: "Inside" });
    await expect(inside).toBeVisible();
    await expect(inside).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    await page.keyboard.press("Escape");
    await expect(inside).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(buttons).toHaveText(["Apply", "Preview", "Reset"]);
    await page.setViewportSize({ width: 1280, height: 820 });
    await expect(buttons).toHaveText(["Reset", "Preview", "Apply"]);
  });
});

test("@webkit phone footer keeps its start action below the alternatives", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${path}?popup`);
  const footer = page.locator("[data-slot=dialog-footer]").first();
  const buttons = footer.getByRole("button");
  await expect(buttons).toHaveText(["Apply", "Preview", "Reset"]);
  await footer.getByRole("button", { name: "Preview" }).click();
  const inside = page.getByRole("button", { name: "Inside" });
  await expect(inside).toBeVisible();
  await expect(inside).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Escape");
  await expect(inside).toBeHidden();
  await expect(buttons).toHaveText(["Apply", "Preview", "Reset"]);
});

test("@webkit four short footer choices share a row only when both labels fit", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(path);
  const footer = page.locator("[data-slot=dialog-footer]");
  const bar = footer.locator("[data-slot=decision-bar]");
  await page.getByLabel("Extra").check();
  await expect(bar).toHaveAttribute("data-layout", "stack");
  await page.getByLabel("Busy").check();
  await expect(bar).toHaveAttribute("data-layout", "pairs");
  const buttons = bar.getByRole("button");
  await expect(buttons).toHaveText(["Publish", "Reload", "Cancel", "Save"]);
  const bounds = await buttons.evaluateAll((items) =>
    items.map((item) => {
      const { y, width } = item.getBoundingClientRect();
      return { y, width };
    }),
  );
  const [main, left, right, last] = bounds;
  if (!main || !left || !right || !last) {
    throw new Error("Missing footer decision");
  }
  expect(left.y).toBe(right.y);
  expect(left.width).toBe(right.width);
  expect(main.width).toBe(last.width);
  expect(main.width).toBeGreaterThan(left.width);
  await buttons.nth(1).evaluate((b) => {
    b.textContent = "Eine längere Auswahl in der Übersetzung";
  });
  await expect(bar).toHaveAttribute("data-layout", "stack");
});

test("a separate Delete keeps its own row after an odd number of secondary actions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${path}?five`);
  const bar = page
    .locator("[data-slot=dialog-footer] [data-slot=decision-bar]")
    .first();
  await expect(bar).toHaveAttribute("data-layout", "pairs");
  const actions = bar.getByRole("button");
  await expect(actions).toHaveText([
    "Save",
    "Reset",
    "Copy",
    "Cancel",
    "Delete",
  ]);
  const remove = actions.last();
  expect(
    await remove.evaluate((button) => button.getBoundingClientRect().width),
  ).toBe(await bar.evaluate((element) => element.clientWidth));
});

test("phone alternatives precede the way back and a sole action fills the footer", async ({
  page,
}) => {
  await page.goto(`${path}?back`);
  const bars = page.getByTestId("choices").locator("[data-slot=decision-bar]");
  const undo = bars.nth(1).getByRole("button", { name: "Undo" });
  await expect(bars.nth(1).getByRole("button")).toHaveText([
    "Undo",
    "Apply all",
    "Cancel",
    "Apply",
  ]);
  await undo.focus();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(bars.nth(1).getByRole("button")).toHaveText([
    "Apply",
    "Apply all",
    "Undo",
    "Cancel",
  ]);
  await expect(undo).toBeFocused();
  await expect(bars.nth(2).getByRole("button")).toHaveText([
    "Save",
    "Download",
    "Back",
  ]);
  await expect(bars.first()).toHaveAttribute("data-layout", "stack");
  expect(
    await bars
      .first()
      .evaluate(
        (bar) =>
          bar.querySelector("button")?.getBoundingClientRect().width ===
          bar.clientWidth,
      ),
  ).toBe(true);
});

test("@webkit Cancel keeps focus as the main action appears and disappears", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${path}?optional`);
  const section = page.getByTestId("optional");
  const controls = section.getByRole("button");
  const cancel = section.getByRole("button", { name: "Cancel" });
  await expect(controls).toHaveText(["Cancel"]);
  await cancel.focus();
  await page.keyboard.press("Enter");
  await expect(controls).toHaveText(["Save", "Cancel"]);
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(controls).toHaveText(["Cancel"]);
  await expect(cancel).toBeFocused();
});

test.describe("a confirmation opened by code on a touch screen", () => {
  const cancelOf = (page: Page) =>
    page.getByRole("alertdialog").getByRole("button", { name: "Cancel" });

  test.beforeEach(async ({ page }) => {
    await page.goto(`${path}?confirm&controlled`);
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(true);
  });

  test("@webkit starts on Cancel after a key", async ({
    browserName,
    page,
  }) => {
    await page.getByRole("textbox", { name: "Name" }).focus();
    await page.keyboard.press(nextButtonKey(browserName));
    await page.keyboard.press(nextButtonKey(browserName));
    await expect(page.getByRole("button", { name: "Remove" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(cancelOf(page)).toBeFocused();
  });

  test("@webkit starts on Cancel after a key on a menu item", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "More" }).press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "Remove item" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(cancelOf(page)).toBeFocused();
  });

  test("@webkit starts on itself after a tap on a menu item", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "More" }).tap();
    await page.getByRole("menuitem", { name: "Remove item" }).tap();
    await expect(page.getByRole("alertdialog")).toBeFocused();
  });

  for (const held of ["nothing", "a text field", "another button"] as const) {
    test(`@webkit starts on itself after a tap while ${held} has the focus`, async ({
      browserName,
      page,
    }) => {
      if (held === "a text field") {
        await page.getByRole("textbox", { name: "Name" }).tap();
        await page.keyboard.type("Item");
      }
      if (held === "another button") {
        await page.getByRole("textbox", { name: "Name" }).focus();
        await page.keyboard.press(nextButtonKey(browserName));
        await expect(page.getByRole("button", { name: "Other" })).toBeFocused();
      }
      await page.getByRole("button", { name: "Remove" }).tap();
      await expect(page.getByRole("alertdialog")).toBeFocused();
    });
  }
});

for (const width of [390, 1280]) {
  test.describe(`simple confirmation at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });

    for (const mode of ["trigger", "controlled"]) {
      test.describe("keyboard", () => {
        test.use({ hasTouch: false, isMobile: false });

        test(`@webkit ${mode} opens on Cancel and a second Enter cancels`, async ({
          page,
        }) => {
          await page.goto(`${path}?confirm&${mode}`);
          await page.getByRole("button", { name: "Remove" }).press("Enter");
          const dialog = page.getByRole("alertdialog");
          await expect(
            dialog.getByRole("button", { name: "Archive" }),
          ).toBeVisible();
          await expect(
            dialog.getByRole("button", { name: "Cancel" }),
          ).toBeFocused();
          await page.keyboard.press("Enter");
          await expect(dialog).toBeHidden();
          await expect(page.locator("output")).toHaveText("Unchanged");
        });
      });

      test(`@webkit ${mode} opens on the dialog after a tap`, async ({
        page,
      }) => {
        await page.goto(`${path}?confirm&${mode}`);
        await page.getByRole("button", { name: "Remove" }).tap();
        const dialog = page.getByRole("alertdialog");
        await expect(dialog).toBeFocused();
        await page.keyboard.press("Space");
        await expect(dialog).toBeVisible();
        await expect(page.locator("output")).toHaveText("Unchanged");
      });
    }
  });
}

test.describe("the focus after an item is deleted", () => {
  /** The list drops the item now, such as on the answer of a refetch. */
  const dropItem = async (page: Page) =>
    await page.evaluate(() => window.dispatchEvent(new Event("drop-item")));
  const scrolled = async (page: Page) =>
    await page.evaluate(() => Math.round(window.scrollY));

  for (const { touch, ...screen } of [
    { width: 390, height: 844, touch: true },
    { width: 1280, height: 820, touch: false },
  ]) {
    test.describe(`at ${screen.width}`, () => {
      test.use({ hasTouch: touch, isMobile: touch, viewport: screen });

      test("@webkit goes back to the button, then to the next item, and the page stays put", async ({
        page,
      }) => {
        await page.goto(`${path}?items`);
        const opener = page.getByRole("button", { name: "Delete First" });
        await opener.scrollIntoViewIfNeeded();
        const before = await scrolled(page);
        await opener.click();
        await page.getByRole("button", { name: "Delete item" }).click();
        await expect(opener).toBeFocused();
        await dropItem(page);
        await expect(opener).toBeHidden();
        await expect(
          page.getByRole("button", { name: "More Second" }),
        ).toBeFocused();
        expect(await scrolled(page)).toBe(before);
      });
    });
  }

  test("@webkit finds the item where a press focuses no button", async ({
    page,
  }) => {
    // As in Safari on a Mac, whose engine elsewhere may focus what is pressed.
    await page.addInitScript(() =>
      document.addEventListener("mousedown", (event) => {
        if (event.target instanceof Element && event.target.closest("button")) {
          event.preventDefault();
        }
      }),
    );
    await page.goto(`${path}?items`);
    const opener = page.getByRole("button", { name: "Delete First" });
    await opener.hover();
    await page.mouse.down();
    await expect(opener).not.toBeFocused();
    await page.mouse.up();
    await page.getByRole("button", { name: "Delete item" }).click();
    await expect(opener).toBeFocused();
    await dropItem(page);
    await expect(opener).toBeHidden();
    await expect(
      page.getByRole("button", { name: "More Second" }),
    ).toBeFocused();
  });

  test("@webkit follows an item deleted from its menu by key, down to the heading", async ({
    page,
  }) => {
    await page.goto(`${path}?items`);
    for (const [item, lands] of [
      ["Third", "More Second"],
      ["Second", "More First"],
      ["First", "Items"],
    ] as const) {
      const more = page.getByRole("button", { name: `More ${item}` });
      await more.press("Enter");
      await expect(
        page.getByRole("menuitem", { name: "Delete" }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      const confirm = page.getByRole("button", { name: "Delete item" });
      await confirm.press("Enter");
      await expect(more).toBeFocused();
      await dropItem(page);
      await expect(more).toBeHidden();
      await expect(
        page
          .getByRole("button", { name: lands })
          .or(page.getByRole("heading", { name: lands })),
      ).toBeFocused();
    }
  });

  // An open dialog hides the page until its effects are cleaned up, and a place
  // is judged only after that, also when the dialog leaves in a single commit.
  for (const { list, opensWith, lands } of [
    { list: "items", opensWith: ["Delete First"], lands: "More Second" },
    { list: "items&single", opensWith: ["Delete First"], lands: "Items" },
    {
      list: "items",
      opensWith: ["Edit First", "Delete this"],
      lands: "More Second",
    },
  ]) {
    test(`@webkit leaves in one commit with its question, from ${opensWith.join(" and ")} to ${lands}`, async ({
      page,
    }) => {
      await page.goto(`${path}?${list}&at-once`);
      for (const name of [...opensWith, "Delete item"]) {
        await page.getByRole("button", { name }).press("Enter");
      }
      await dropItem(page);
      await expect(page.getByText("Delete First")).toHaveCount(0);
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(
        page
          .getByRole("button", { name: lands })
          .or(page.getByRole("heading", { name: lands })),
      ).toBeFocused();
    });
  }

  test("@webkit stays where the person went in the meantime", async ({
    page,
  }) => {
    await page.goto(`${path}?items`);
    const opener = page.getByRole("button", { name: "Delete First" });
    await opener.click();
    await page.getByRole("button", { name: "Delete item" }).click();
    await expect(opener).toBeFocused();
    const field = page.getByRole("textbox", { name: "Note Third" });
    await field.click();
    await dropItem(page);
    await expect(opener).toBeHidden();
    await expect(field).toBeFocused();
  });
});
