/**
 * An answer's footer holds its actions and its sources row, with the "+N more
 * consulted" disclosure, on one row.
 *
 * The bench at `/dev?visual=chat-answer-footer` renders a finished turn through
 * the real transcript. The disclosure's trigger stays in the row and its
 * sources open across the row's full width below it, so opening them moves
 * nothing a reader is pointing at.
 */

import {
  expect,
  expectGeometry,
  expectUniformRow,
  ROW_VIEWPORTS,
  stableBoundingBox,
  test,
} from "../helpers/stable-geometry";

// Items of one row share a vertical centre; subpixel layout can split it.
const EPSILON_PX = 1;

test("the answer footer keeps its actions and consulted sources on one row", async ({
  page,
}) => {
  await page.goto("/dev?visual=chat-answer-footer", {
    waitUntil: "domcontentloaded",
  });
  const footer = page.locator("[data-chat-answer-footer]").last();
  // The disclosure folds what the answer consulted into the sources row; its
  // label is translated, so the "ar" project finds it by its mark, not by name.
  const trigger = footer
    .locator(
      "[data-chat-answer-citations] [data-chat-answer-consulted-trigger]",
    )
    .first();
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  const centre = async (selector: string) => {
    const box = await stableBoundingBox(page, footer.locator(selector).first());
    return box.y + box.height / 2;
  };
  const actions = await centre("[data-chat-answer-actions]");
  const duration = await centre("[data-chat-turn-duration]");
  const closed = await stableBoundingBox(page, trigger);
  expectGeometry(duration, actions, EPSILON_PX);
  expectGeometry(closed.y + closed.height / 2, actions, EPSILON_PX);
  await expect(
    footer.locator(
      "[data-chat-answer-citations-divider] [data-ui-row-divider]",
    ),
  ).toBeVisible();

  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const panel = footer.locator('[data-slot="collapsible-panel"]');
  await expect(panel).toBeVisible();

  const opened = await stableBoundingBox(page, trigger);
  const panelBox = await stableBoundingBox(page, panel);
  const footerBox = await stableBoundingBox(page, footer);
  expectGeometry(opened.y, closed.y, EPSILON_PX);
  expect(panelBox.y).toBeGreaterThan(opened.y + opened.height - EPSILON_PX);
  expectGeometry(panelBox.width, footerBox.width, EPSILON_PX);
});

/** A fixed start for the page clock (2026-01-01 UTC). */
const PAGE_CLOCK_START_MS = 1_767_225_600_000;
/** Past any page load: the clock pauses here before Copy is pressed. */
const PAGE_CLOCK_PAUSE_MS = PAGE_CLOCK_START_MS + 600_000;

for (const viewport of ROW_VIEWPORTS) {
  test.describe(`at ${String(viewport.width)}px`, () => {
    test.use({ viewport });

    test(`the answer footer is one uniform row at both transcript densities`, async ({
      page,
    }) => {
      await page.goto("/dev?visual=chat-follow-ups", {
        waitUntil: "domcontentloaded",
      });
      for (const density of ["default", "compact"] as const) {
        const footer = page
          .locator(`[data-chat-density="${density}"] [data-chat-answer-footer]`)
          .last();
        await expect(footer.locator("[data-chat-turn-duration]")).toBeVisible();
        await expectUniformRow(page, footer);
      }
    });

    test.describe("while Copy reads Copied", () => {
      test.use({ permissions: ["clipboard-read", "clipboard-write"] });

      for (const density of ["default", "compact"] as const) {
        test(`the ${density} answer footer stays one uniform row`, async ({
          page,
        }) => {
          // A paused page clock holds "Copied" while the row is measured; it
          // would otherwise revert after a moment.
          await page.clock.install({ time: PAGE_CLOCK_START_MS });
          await page.goto("/dev?visual=chat-follow-ups", {
            waitUntil: "domcontentloaded",
          });
          const footer = page
            .locator(
              `[data-chat-density="${density}"] [data-chat-answer-footer]`,
            )
            .last();
          await expect(
            footer.locator("[data-chat-turn-duration]"),
          ).toBeVisible();
          await page.clock.pauseAt(PAGE_CLOCK_PAUSE_MS);
          // The copy control is the item that announces its state.
          await footer
            .locator("[data-ui-row-item]")
            .filter({ has: page.locator("[aria-live]") })
            .click();
          await expect(footer.locator("[data-copied]")).toBeVisible();
          await expectUniformRow(page, footer, { sampling: "driver-polls" });
        });
      }
    });
  });
}
