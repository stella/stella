import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { apiDelete, apiGet, apiPost } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import {
  stableBoundingBox,
  waitForStableGeometry,
} from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const createdSkillSchema = v.object({ id: v.string() });
const VIEWS = ["Overview", "Edit", "Tests", "Monitor", "Settings"] as const;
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

    ...(row.getAttribute("role") !== "tablist" &&
    (box.left < 0 || box.right > innerWidth)
      ? [`${name}: outside`]
      : []),
    ...(cut ? [`${name}: cut`] : []),
  ]);
};

test("the breadcrumb reopens either file from Settings", async ({
  page,
  request,
}) => {
  const { id } = v.parse(
    createdSkillSchema,
    await apiPost(request, "/skills", {
      body: "Read the guide.",
      description: "Checks an agreement.",
      name: `File navigation ${randomUUID().slice(0, 8)}`,
      scope: "private",
    }),
  );
  const path = `/skills/${id}`;
  try {
    const { copyVersion } = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `${path}?state=draft`,
    );
    await apiPost(request, `${path}/resources`, {
      path: "references/guide.md",
      content: "Review the terms.",
      expectedCopyVersion: copyVersion,
    });
    await page.goto(
      `/knowledge/tools/skills/${id}?file=references%2Fguide.md`,
      { waitUntil: "commit" },
    );
    const header = page
      .locator("header")
      .filter({ has: page.getByRole("button", { name: "Switch file" }) });
    const file = header.getByText("guide.md", { exact: true });
    await expect(file).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    for (const name of ["guide.md", "SKILL.md"]) {
      await page.getByRole("tab", { name: "Settings", exact: true }).click();
      await expect(file).toBeHidden();
      await page.getByRole("button", { name: "Switch file" }).click();
      const option = page.getByRole("option").filter({ hasText: name });
      await expect(option).not.toHaveAttribute("aria-current", "page");
      await option.click();
      await expect(page.getByRole("tabpanel", { name: "Edit" })).toBeVisible();
      if (name === "guide.md") {
        await expect(file).toBeVisible();
      } else {
        await expect(page).toHaveURL(/\?view=text$/u);
      }
    }
  } finally {
    await apiDelete(request, path);
  }
});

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
        const heading = page.getByRole("heading", {
          level: 1,
          name,
          exact: true,
        });
        await expect(heading).toBeVisible();
        const titleBox = await stableBoundingBox(page, heading);
        const column = await stableBoundingBox(
          page,
          page.locator('[data-slot="skill-overview"] > div:first-child'),
        );
        expect(titleBox.x).toBe(column.x);
        expect(titleBox.width).toBe(column.width);
        if (width <= 390) {
          await expect(
            header.getByRole("button", { name: "Publish", exact: true }),
          ).toBeVisible();
          expect(
            await header.evaluate((node) => node.closest("header") !== null),
          ).toBe(true);
          const more = header.getByRole("button", { name: "Actions" });
          await more.click();
          const items = page.getByRole("menuitem");
          await expect(items.first()).toHaveAccessibleName("Proposals");
          await expect(items.nth(1)).toHaveAccessibleName(
            "History · Not published",
          );
          await page
            .getByRole("menuitem", { name: "History · Not published" })
            .click();
          await expect(
            page.getByRole("menu").getByText("History", { exact: true }),
          ).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(more).toBeFocused();
          await more.click();
          await page.getByRole("menuitem", { name: "Proposals" }).click();
          await expect(
            page.getByRole("dialog", { name: "Proposals" }),
          ).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(page.getByRole("dialog")).toHaveCount(0);
        }
        const row = page
          .locator('[data-slot="skill-page-tools"]')
          .getByRole("tablist");
        const overview = row.getByRole("tab", { name: "Overview" });
        await overview.focus();
        await page.keyboard.press("ArrowRight");
        await expect(row.getByRole("tab", { name: "Edit" })).toBeFocused();
        await expect(overview).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Enter");
        await expect(
          page.getByRole("tabpanel", { name: "Edit" }),
        ).toBeVisible();
        await page.keyboard.press("ArrowLeft");
        await page.keyboard.press("Space");
        await expect(overview).toHaveAttribute("aria-selected", "true");
        await page
          .getByRole("button", { name: /Not tried on a finished matter/u })
          .click();
        await expect(
          row.getByRole("tab", { name: "Tests", selected: true }),
        ).toBeFocused();
        await expect(page).toHaveURL(/\?view=tests$/u);
        await page.goBack({ waitUntil: "commit" });
        await expect(overview).toHaveAttribute("aria-selected", "true");
        await page.goForward({ waitUntil: "commit" });
        await expect(
          page.getByRole("tabpanel", { name: "Tests" }),
        ).toBeVisible();
        for (const view of VIEWS) {
          const tab = row.getByRole("tab", { name: view, exact: true });
          await tab.click();
          await expect(tab).toHaveAttribute("aria-selected", "true");
          await expect(
            page.getByRole("tabpanel", { name: view, exact: true }),
          ).toBeVisible();
          await waitForStableGeometry(page, row);
          await expect(tab).toBeInViewport({ ratio: 0.99 });
          expect(await row.evaluate(misplacedControls), view).toEqual([]);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          await expect(
            page.getByRole("heading", { level: 1, name, exact: true }),
          ).toHaveCount(1);
        }
        const settings = page.getByRole("tabpanel", { name: "Settings" });
        const field = await stableBoundingBox(
          page,
          settings.getByRole("textbox", { name: "Name", exact: true }),
        );
        const picker = settings.getByRole("button", { name: /^Change icon:/u });
        const arrow = await stableBoundingBox(
          page,
          picker.locator("svg").last().locator("path, polyline"),
        );
        expect(
          Math.abs(field.x + field.width - arrow.x - arrow.width),
        ).toBeLessThanOrEqual(2);
      } finally {
        await apiDelete(request, `/skills/${id}`);
      }
    });
  });
}
test("a draft note waits on the text tab with its typed words", async ({
  page,
  request,
}) => {
  const { id } = v.parse(
    createdSkillSchema,
    await apiPost(request, "/skills", {
      name: "Notice period",
      scope: "private",
      description: "Checks deadlines.",
      body: "Termination",
    }),
  );
  const path = `/skills/${id}`;
  try {
    const { copyVersion } = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `${path}?state=draft`,
    );
    await apiPost(request, `${path}/publish`, {
      expectedCopyVersion: copyVersion,
    });
    await page.goto(`/knowledge/tools/skills/${id}?view=text`, {
      waitUntil: "commit",
    });
    const passage = page
      .getByLabel("Markdown source")
      .getByText("Termination", { exact: true });
    await expect(passage).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    const box = await stableBoundingBox(page, passage);
    await page.mouse.move(box.x + 1, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 72, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.getByRole("button", { name: "Note", exact: true }).click();
    const input = page.getByPlaceholder("What is wrong here?");
    await input.fill("Check the date");
    await page.getByRole("tab", { name: "Settings" }).click();
    await expect(input).toBeHidden();
    await page.getByRole("tab", { name: "Edit" }).click();
    await expect(input).toBeVisible();
    await expect(input).toHaveValue("Check the date");
  } finally {
    await page.goto("about:blank", { waitUntil: "commit" });
    await apiDelete(request, path);
  }
});

test("a note opened from Settings reveals its passage far down the text", async ({
  page,
  request,
}) => {
  const passage = "Check the final notice period";
  const body = [
    ...Array.from(
      { length: 80 },
      (_, index) => `Clause ${index + 1}. Read the rent adjustments.`,
    ),
    passage,
    "End of instructions.",
  ].join("\n\n");
  const { id } = v.parse(
    createdSkillSchema,
    await apiPost(request, "/skills", {
      name: "Lease review",
      scope: "private",
      description: "Checks deadlines.",
      body,
    }),
  );
  const path = `/skills/${id}`;
  try {
    const { copyVersion } = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `${path}?state=draft`,
    );
    await apiPost(request, `${path}/publish`, {
      expectedCopyVersion: copyVersion,
    });
    const revisions = await apiGet<
      ApiOk<"v1/skills/:skillId/revisions", "get">
    >(request, `${path}/revisions`);
    const { id: revisionId } = v.parse(
      createdSkillSchema,
      revisions.items.at(0),
    );
    const revision = await apiGet<
      ApiOk<"v1/skills/:skillId/revisions/:revisionId", "get">
    >(request, `${path}/revisions/${revisionId}`);
    const rangeStart = revision.body.indexOf(passage);
    expect(rangeStart).toBeGreaterThan(0);
    await apiPost(request, `${path}/comments`, {
      revisionId,
      rangeStart,
      rangeEnd: rangeStart + passage.length,
      body: "Is notice required?",
    });
    await page.goto(`/knowledge/tools/skills/${id}?view=settings`, {
      waitUntil: "commit",
    });
    await page
      .locator('[data-slot="skill-header-controls"]')
      .getByRole("button", { name: "Actions", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "Proposals" }).click();
    await page.getByRole("button", { name: passage }).click();
    await expect(
      page.getByRole("tab", { name: "Edit", selected: true }),
    ).toBeVisible();
    const note = page.getByRole("group", { name: "Note", exact: true });
    await expect(note).toBeInViewport();
    await expect(note).toContainText("Is notice required?");
    await page.getByRole("tab", { name: "Settings" }).click();
    await expect(note).toBeHidden();
    await page.getByRole("tab", { name: "Edit" }).click();
    await expect(note).toBeInViewport();
  } finally {
    await page.goto("about:blank", { waitUntil: "commit" });
    await apiDelete(request, path);
  }
});
