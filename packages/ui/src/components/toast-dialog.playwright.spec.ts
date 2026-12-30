import { expect, type Locator, type Page, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/toast-dialog.fixture.html";
const surfaces = [
  "short dialog",
  "tall dialog",
  "fullscreen dialog",
  "alert dialog",
  "sheet",
] as const;
const viewports = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 640, height: 800 },
  { width: 768, height: 1024 },
  { width: 1024, height: 700 },
  { width: 1440, height: 900 },
] as const;
const STACK = "[data-slot=toast-viewport]";
const TOAST = `${STACK} > [data-position]`;

/**
 * The buttons of `popup` that a pointer cannot reach at their middle or near
 * an edge: covered by a notice, scrolled away or off the screen.
 */
const unreachableButtons = async (popup: Locator) =>
  popup.evaluate((element, toastSelector) => {
    const { ownerDocument: root } = element;
    const moving = [element, ...root.querySelectorAll(toastSelector)].some(
      (part) => part.getAnimations().length > 0,
    );
    if (moving) {
      return "moving";
    }
    return [...element.querySelectorAll("button")]
      .filter((button) => {
        const { bottom, height, left, right, top, width } =
          button.getBoundingClientRect();
        const middle = { x: left + width / 2, y: top + height / 2 };
        return [
          middle,
          { x: middle.x, y: top + 3 },
          { x: middle.x, y: bottom - 3 },
          { x: left + 3, y: middle.y },
          { x: right - 3, y: middle.y },
        ].some(({ x, y }) => !button.contains(root.elementFromPoint(x, y)));
      })
      .map((button) => button.getAttribute("aria-label") ?? button.textContent);
  }, TOAST);

const saveOn = async (page: Page, surface: string) => {
  await page.getByRole("button", { name: surface, exact: true }).click();
  const save = page.getByRole("button", { name: "Save", exact: true });
  const popup = page
    .locator("[role=dialog], [role=alertdialog]")
    .filter({ has: save });
  await popup.getByRole("button", { name: "Save", exact: true }).click();
  return popup;
};

const saveIn = async (page: Page, surface: string) => {
  await page.goto(fixturePath);
  return await saveOn(page, surface);
};

for (const surface of surfaces) {
  test(`notices leave the buttons of a ${surface} free`, async ({ page }) => {
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      const popup = await saveIn(page, surface);
      await expect(page.locator(TOAST)).toHaveCount(2);
      await expect
        .poll(async () => unreachableButtons(popup), {
          message: `buttons covered at ${viewport.width}px`,
        })
        .toEqual([]);
      // Pointing at the notices spreads the stack to its full height.
      await page.locator(TOAST).first().hover();
      await expect(page.locator(`${TOAST}[data-expanded]`)).toHaveCount(2);
      await expect
        .poll(async () => unreachableButtons(popup), {
          message: `buttons covered at ${viewport.width}px, notices spread out`,
        })
        .toEqual([]);
    }
  });
}

const lowScreens = [
  { width: 640, height: 360 },
  { width: 1280, height: 260 },
  // A desktop at 400 percent zoom, and a phone with its keyboard open.
  { width: 320, height: 256 },
  { width: 390, height: 420 },
] as const;
const STATUS_BAR_PX = 47;

for (const surface of [
  "dialog of many clauses",
  "alert dialog of many clauses",
  "sheet of many clauses",
] as const) {
  test(`three long notices leave the buttons of a ${surface} free on a low screen`, async ({
    page,
  }) => {
    for (const viewport of lowScreens) {
      for (const inset of [0, STATUS_BAR_PX]) {
        // A phone's status bar does not come with a zoomed desktop.
        if (inset > 0 && viewport.width === 320) {
          continue;
        }
        const screen = `${viewport.width}x${viewport.height}, inset ${inset}`;
        await page.setViewportSize(viewport);
        await page.goto(fixturePath);
        await page.evaluate((top) => {
          document.documentElement.style.setProperty(
            "--safe-area-top",
            `${top}px`,
          );
        }, inset);
        const popup = await saveOn(page, surface);
        await expect(page.locator(TOAST)).toHaveCount(3);
        await expect
          .poll(async () => unreachableButtons(popup), {
            message: `buttons covered at ${screen}`,
          })
          .toEqual([]);
        await page.locator(STACK).hover();
        await expect(page.locator(`${TOAST}[data-expanded]`)).toHaveCount(3);
        await expect
          .poll(async () => unreachableButtons(popup), {
            message: `buttons covered at ${screen}, notices spread out`,
          })
          .toEqual([]);
        // What does not fit is reached by scrolling the stack itself.
        const last = page.getByText("First clause not saved", { exact: true });
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport();
        await expect
          .poll(async () => unreachableButtons(popup), {
            message: `buttons covered at ${screen}, notices scrolled`,
          })
          .toEqual([]);
      }
    }
  });
}

test("the inset of the screen counts once above the notices and the dialog", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const surface of ["fullscreen dialog", "sheet"] as const) {
    const tops: number[] = [];
    for (const inset of [0, STATUS_BAR_PX]) {
      await page.goto(fixturePath);
      await page.evaluate((top) => {
        document.documentElement.style.setProperty(
          "--safe-area-top",
          `${top}px`,
        );
      }, inset);
      const popup = await saveOn(page, surface);
      await expect(page.locator(TOAST)).toHaveCount(2);
      await expect
        .poll(async () => unreachableButtons(popup), {
          message: `buttons of a ${surface} covered, inset ${inset}`,
        })
        .toEqual([]);
      const title = await popup.getByRole("heading").boundingBox();
      tops.push(title?.y ?? Number.NaN);
    }
    const [without, withInset] = tops;
    expect(withInset).toBeGreaterThan(Number(without));
    expect(Number(withInset) - Number(without)).toBeLessThanOrEqual(
      STATUS_BAR_PX + 1,
    );
  }
});

test("three long notices leave a dialog half of a low screen", async ({
  page,
}) => {
  for (const viewport of [
    { width: 640, height: 360 },
    { width: 844, height: 390 },
    { width: 320, height: 640 },
  ]) {
    await page.setViewportSize(viewport);
    const popup = await saveIn(page, "dialog of many clauses");
    await expect(page.locator(TOAST)).toHaveCount(3);
    await expect
      .poll(async () => unreachableButtons(popup), {
        message: `buttons covered at ${viewport.width}x${viewport.height}`,
      })
      .toEqual([]);
    const height = await popup.evaluate(
      (element) => element.getBoundingClientRect().height,
    );
    expect(height).toBeGreaterThanOrEqual(viewport.height / 2);
  }
});

const fadeOf = async (page: Page) =>
  page
    .locator(STACK)
    .evaluate((stack) => [
      stack.style.getPropertyValue("--scroll-fade-top"),
      stack.style.getPropertyValue("--scroll-fade-bottom"),
    ]);

test("a spread stack fades only where there is more, and shows the whole notice the keyboard reaches", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await saveIn(page, "tall dialog");
  await expect(page.locator(TOAST)).toHaveCount(2);
  await expect.poll(async () => fadeOf(page)).toEqual(["0px", "0px"]);

  await saveIn(page, "dialog of many clauses");
  await expect(page.locator(TOAST)).toHaveCount(3);
  await expect.poll(async () => fadeOf(page)).toEqual(["0px", "0px"]);

  await page.keyboard.press("F6");
  await expect(page.locator(`${TOAST}[data-expanded]`)).toHaveCount(3);
  await expect.poll(async () => fadeOf(page)).toEqual(["0px", "64px"]);

  for (const clause of ["Third", "Second", "First"]) {
    const notice = page
      .locator(TOAST)
      .filter({ hasText: `${clause} clause not saved` });
    const reached = async () =>
      notice.evaluate((element) => element.contains(document.activeElement));
    // Each notice holds at most itself, its text and its close button.
    for (let step = 0; step < 4 && !(await reached()); step += 1) {
      await page.keyboard.press("Tab");
    }
    expect(await reached(), `${clause} notice reached`).toBe(true);
    await expect
      .poll(
        async () =>
          notice.evaluate((element, stackSelector) => {
            const stack = element.closest(stackSelector);
            const inside = stack?.getBoundingClientRect();
            const box = element.getBoundingClientRect();
            return (
              inside !== undefined &&
              box.top >= inside.top - 1 &&
              box.bottom <= inside.bottom + 1
            );
          }, STACK),
        { message: `${clause} notice in full view` },
      )
      .toBe(true);
  }
  await expect.poll(async () => fadeOf(page)).toEqual(["64px", "0px"]);
});

test("only an open dialog needs the scrolling stack, even with notices already present", async ({
  page,
}) => {
  await page.goto(fixturePath);
  const stack = page.locator(STACK);
  await expect(stack).toHaveAttribute("data-position", "bottom-right");
  await expect.poll(async () => fadeOf(page)).toEqual(["", ""]);
  const popup = await saveOn(page, "short dialog");
  await expect(stack).toHaveAttribute("data-position", "top-right");
  await expect(page.locator(TOAST)).toHaveCount(2);
  await expect.poll(async () => fadeOf(page)).toEqual(["0px", "0px"]);
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await expect.poll(async () => fadeOf(page)).toEqual(["", ""]);
  await expect(stack).toHaveAttribute("data-position", "bottom-right");
  await expect(page.locator(TOAST)).toHaveCount(2);
  await expect(
    page.getByRole("button", { name: "short dialog", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(stack).toHaveAttribute("data-position", "top-right");
  await expect(page.locator(TOAST)).toHaveCount(2);
});
