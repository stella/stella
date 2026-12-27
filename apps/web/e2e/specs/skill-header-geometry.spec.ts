import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { apiDelete, apiPost } from "../helpers/api";
import { openSkillText } from "../helpers/skill-page";
import { waitForStableGeometry } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const createdSkillSchema = v.object({ id: v.string() });
const VIEWS = ["Configure", "Monitor", "Tests", "How it runs"] as const;
const WIDTHS = [1440, 390, 360] as const;

/** What keeps the row's controls from standing on one line, whole. */
const misplacedControls = (row: Element) => {
  const controls = [...row.querySelectorAll("button, [role=combobox]")]
    .map((control) => ({
      box: control.getBoundingClientRect(),
      cut: [control, ...control.querySelectorAll("span")].some(
        (part) =>
          getComputedStyle(part).overflowX !== "visible" &&
          part.scrollWidth > part.clientWidth + 1,
      ),
      name: control.getAttribute("aria-label") ?? control.textContent,
    }))
    .filter(({ box }) => box.width > 0);
  const [first] = controls;
  if (first === undefined) {
    return ["no controls"];
  }
  const centre = ({ height, top }: DOMRect) => top + height / 2;
  return controls.flatMap(({ box, cut, name }) => [
    ...(Math.abs(box.height - first.box.height) > 0.5
      ? [`${name}: height`]
      : []),
    ...(Math.abs(centre(box) - centre(first.box)) > 0.5
      ? [`${name}: centre`]
      : []),
    ...(box.left < 0 || box.right > innerWidth ? [`${name}: outside`] : []),
    ...(cut ? [`${name}: cut`] : []),
  ]);
};

for (const width of WIDTHS) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { height: 800, width } });

    test("every view of a skill keeps its controls on one line", async ({
      page,
      request,
    }) => {
      const name = `Agreement review ${randomUUID().slice(0, 8)}`;
      const { id } = v.parse(
        createdSkillSchema,
        await apiPost(request, "/skills", {
          body: "Read it.",
          description: "Checks an agreement.",
          name,
          scope: "private",
        }),
      );
      try {
        await page.goto(`/knowledge/tools/skills/${id}`, {
          waitUntil: "commit",
        });
        const header = page.locator('[data-slot="skill-header-controls"]');
        await expect(header).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await waitForStableGeometry(page, header);
        expect(
          await header.evaluate(misplacedControls),
          `top bar at ${width} px`,
        ).toEqual([]);
        // The views stand over the text, once it is opened.
        await openSkillText(page);
        const row = page.locator('[data-slot="skill-page-tools"]');
        for (const view of VIEWS) {
          await row.getByRole("combobox").click();
          await page.getByRole("option", { exact: true, name: view }).click();
          await expect(row.getByRole("combobox")).toHaveText(view);
          await waitForStableGeometry(page, row);
          expect(
            await row.evaluate(misplacedControls),
            `${view} at ${width} px`,
          ).toEqual([]);
          await expect(page.getByText(name, { exact: true })).toHaveCount(1);
        }
      } finally {
        await apiDelete(request, `/skills/${id}`);
      }
    });
  });
}
