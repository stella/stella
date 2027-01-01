import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { apiDelete, apiPost } from "../helpers/api";
import { openSkillText } from "../helpers/skill-page";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const createdSkillSchema = v.object({ id: v.string() });
const framesSchema = v.array(
  v.object({
    boxTop: v.number(),
    covered: v.boolean(),
    panelText: v.boolean(),
  }),
);

/** Records, frame by frame, where the box stands on the instructions panel. */
const recordComposerFrames = () => {
  const frames: { boxTop: number; covered: boolean; panelText: boolean }[] = [];
  Object.assign(window, { skillComposerFrames: frames });
  const sample = () => {
    const panel = document.querySelector(
      '[data-slot="skill-editor-instructions"]',
    );
    const box = panel?.querySelector('[data-slot="docked-chat-composer"]');
    const title = panel?.querySelector('[data-slot="skill-file-title"]');
    if (panel && box && title) {
      const { bottom, top } = box.getBoundingClientRect();
      const { bottom: headerEnd } = title.getBoundingClientRect();
      const text = panel.querySelector(".md-editor");
      frames.push({
        boxTop: Math.round(top - panel.getBoundingClientRect().top),
        covered: top < headerEnd && bottom > 0,
        panelText:
          text !== null && getComputedStyle(text).visibility === "visible",
      });
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
};

const TEXTS = [
  { label: "a long text", body: "# Lease review\n\nRead it.\n\n".repeat(60) },
  { label: "a text of one line", body: "Read it." },
] as const;

for (const { body, label } of TEXTS) {
  test(`the instruction box arrives with ${label} and never covers its header`, async ({
    page,
    request,
  }) => {
    const { id } = v.parse(
      createdSkillSchema,
      await apiPost(request, "/skills", {
        body,
        description: "Checks a lease.",
        name: `Lease review ${randomUUID().slice(0, 8)}`,
        scope: "private",
      }),
    );
    try {
      await page.addInitScript(recordComposerFrames);
      // The editor's own code arrives last: the panel stands without its text.
      await page.route(/markdown-hybrid-editor\.impl/u, async (route) => {
        await page.locator('[data-slot="skill-body-pending"]').waitFor();
        await route.continue();
      });
      await page.goto(`/knowledge/tools/skills/${id}`, { waitUntil: "commit" });
      await openSkillText(page);
      await expect(
        page.getByRole("textbox", {
          name: "What would you like to change about the skill?",
        }),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });

      const frames = v.parse(
        framesSchema,
        await page.evaluate(() =>
          Object.entries(window)
            .find(([key]) => key === "skillComposerFrames")
            ?.at(1),
        ),
      );
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.filter(({ covered }) => covered)).toEqual([]);
      expect(frames.filter(({ panelText }) => !panelText)).toEqual([]);
      expect(new Set(frames.map(({ boxTop }) => boxTop)).size).toBe(1);
    } finally {
      await apiDelete(request, `/skills/${id}`);
    }
  });
}
