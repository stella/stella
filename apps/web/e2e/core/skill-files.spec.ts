import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import { apiGet } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const CHECKLIST = "references/checklist.md";
const MOVED_CHECKLIST = "references/rules/checklist.md";
const NEW_FILE = "references/escalation.md";
const RENAMED_FILE = "references/approvals.md";
/** The line the test model adds to the file it moves. */
const REVIEW_NOTE = "Reviewed at the start of every year.";

test(
  "a skill started from a template changes its files in a draft, publishes them, and gives a later draft up",
  { tag: CORE_WORKFLOW.skillFiles },
  async ({ colleague, page }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

    // 1. The owner starts a team skill from a template and publishes it,
    // which switches it on.
    await page.goto("/knowledge/tools/skills/new", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Start from a template", exact: true })
      .click(ready);
    const templates = page.getByRole("dialog", {
      name: "How should your skill work?",
    });
    await templates
      .getByRole("combobox", { name: "Visibility", exact: true })
      .click(ready);
    await page
      .getByRole("option", { name: "Everyone in the team", exact: true })
      .click(ready);
    await templates
      .getByRole("button", { name: /^Check against rules/u })
      .click(ready);
    await expect(page).toHaveURL(
      /\/knowledge\/tools\/skills\/[\da-f-]{36}/u,
      ready,
    );
    const skillId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    const skillPath = `/knowledge/tools/skills/${skillId}`;
    const publish = page.getByRole("button", { name: "Publish", exact: true });
    await publish.click(ready);
    await expect(
      page.getByRole("button", { name: /^Published\b/u }),
    ).toBeVisible(ready);

    const readSkill = async (state: "" | "?state=draft" = "") =>
      await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
        colleague.api,
        `/skills/${skillId}${state}`,
      );
    const pathsOf = async (state: "" | "?state=draft" = "") =>
      (await readSkill(state)).resources.map(({ path }) => path).toSorted();
    await expect
      .poll(async () => (await readSkill()).enabled, ready)
      .toBe(true);
    const first = await readSkill();
    const firstPaths = await pathsOf();
    expect(firstPaths).toContain(CHECKLIST);
    expect(first.body).toContain(`\`${CHECKLIST}\``);

    // 2. A file is added and renamed, and the assistant is asked to move the
    // checklist. All of it waits in the draft, also after a reload.
    const file = (name: string) =>
      page
        .getByRole("button", { name: new RegExp(`^${name}\\b`, "u") })
        .and(page.locator("[aria-pressed]"));
    const instructionFor = (path: string) =>
      page.getByRole("textbox", {
        name: `What should change in ${path}?`,
        exact: true,
      });
    await page.getByRole("button", { name: "Add", exact: true }).click(ready);
    await page
      .getByRole("menuitem", { name: "New file", exact: true })
      .click(ready);
    const fileName = page.getByRole("textbox", {
      name: "File name",
      exact: true,
    });
    await fileName.fill(NEW_FILE, ready);
    await fileName.press("Enter", ready);
    await expect(instructionFor(NEW_FILE)).toBeVisible(ready);
    await file("escalation.md").press("F2", ready);
    const rename = page.getByRole("textbox", { name: "Name", exact: true });
    await rename.fill("approvals.md", ready);
    await rename.press("Enter", ready);
    await expect(
      file("approvals.md"),
      "the renamed file stands in the list",
    ).toBeVisible(ready);
    await page.goto(skillPath, { waitUntil: "commit" });
    await expect(file("approvals.md")).toBeVisible(ready);

    await file("checklist.md").click(ready);
    const instruction = instructionFor(CHECKLIST);
    await instruction.fill(MOCK_CHAT_PROMPT.moveSkillFile, ready);
    await instruction.press("Enter", ready);
    const proposed = page.getByRole("dialog", { name: "Review file changes" });
    await expect(proposed.getByText(REVIEW_NOTE)).toBeVisible(ready);
    await proposed
      .getByRole("button", { name: "Accept", exact: true })
      .click(ready);
    await expect(proposed).toBeHidden(ready);
    expect(await pathsOf("?state=draft")).toEqual(
      [
        ...firstPaths.filter((path) => path !== CHECKLIST),
        RENAMED_FILE,
        MOVED_CHECKLIST,
      ].toSorted(),
    );
    expect(await pathsOf(), "a draft leaves the published files alone").toEqual(
      firstPaths,
    );

    // 3. The owner looks through the changes and publishes them; a colleague
    // gets the files and instructions that point at them.
    await page.goto(skillPath, { waitUntil: "commit" });
    await publish.click(ready);
    await expect(page).toHaveURL(
      new RegExp(`${skillPath}/changes$`, "u"),
      ready,
    );
    await expect(
      page.getByRole("button", { name: /^approvals\.md\b/u }),
      "the review lists the new file",
    ).toBeVisible(ready);
    await page.getByRole("button", { name: /^checklist\.md\b/u }).click(ready);
    await expect(
      page.getByRole("paragraph").filter({ hasText: REVIEW_NOTE }),
      "the review shows the added line",
    ).toBeVisible(ready);
    await publish.click(ready);
    await expect(page).toHaveURL(new RegExp(`${skillPath}$`, "u"), ready);
    const second = await readSkill();
    const secondPaths = await pathsOf();
    expect(secondPaths, "a colleague gets the moved file").toEqual(
      expect.arrayContaining([RENAMED_FILE, MOVED_CHECKLIST]),
    );
    expect(secondPaths).not.toContain(CHECKLIST);
    expect(
      second.resources.find(({ path }) => path === MOVED_CHECKLIST)?.content,
    ).toContain(REVIEW_NOTE);
    expect(
      second.body,
      "the instructions name the file where it is now",
    ).toContain(`\`${MOVED_CHECKLIST}\``);
    expect(second.body).not.toContain(`\`${CHECKLIST}\``);

    // 4. A later draft without the new file is given up. The server does it,
    // but its answer is lost: asking again ends in the same published skill.
    await file("approvals.md").press("Delete", ready);
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);
    await expect
      .poll(async () => await pathsOf("?state=draft"), ready)
      .not.toContain(RENAMED_FILE);
    expect(await pathsOf()).toEqual(secondPaths);
    let lost = 0;
    await page.route(
      (url) =>
        url.pathname.replace(/\/$/u, "") === `/v1/skills/${skillId}/draft`,
      async (route) => {
        if (route.request().method() !== "DELETE" || lost > 0) {
          await route.fallback();
          return;
        }
        lost += 1;
        await route.fetch();
        await route.abort("connectionreset");
      },
    );
    await page
      .locator('[data-slot="skill-header-controls"]')
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Discard changes", exact: true })
      .click(ready);
    const question = page.getByRole("alertdialog", {
      name: "Discard unpublished changes?",
    });
    const discard = question.getByRole("button", {
      name: "Discard changes",
      exact: true,
    });
    await discard.click(ready);
    await expect
      .poll(async () => await pathsOf("?state=draft"), {
        ...ready,
        message: "the draft is given up",
      })
      .toEqual(secondPaths);
    await expect(discard).toBeEnabled(ready);
    await discard.click(ready);
    await expect(question).toBeHidden(ready);
    expect(lost).toBe(1);
    await expect(file("approvals.md")).toBeVisible(ready);
    await page.goto(skillPath, { waitUntil: "commit" });
    await expect(file("approvals.md")).toBeVisible(ready);
    expect((await readSkill("?state=draft")).draft).toBeNull();
    expect(await pathsOf()).toEqual(secondPaths);
  },
);
