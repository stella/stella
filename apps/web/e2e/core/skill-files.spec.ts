import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import { apiGet } from "../helpers/api";
import { loseFirstReply } from "../helpers/lost-reply";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, type ApiCall } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { openSkillText } from "../helpers/skill-page";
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
  async ({ browserErrors, colleague, ownOrganization, page }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

    // 1. The owner starts a team skill from a template. Its first publication
    // switches it on.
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
      .getByRole("option", { name: "Everyone in the firm", exact: true })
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
    const [published] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === `/v1/skills/${skillId}/publish`,
        ready,
      ),
      publish.click(ready),
    ]);
    expect(published.ok()).toBe(true);

    const readSkill = async (state: "" | "?state=draft" = "") =>
      await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
        state === "?state=draft" ? ownOrganization.api : colleague.api,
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
    await openSkillText(page);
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
    await openSkillText(page);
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
    const reader = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      colleague.api,
      `/skills/${skillId}?state=draft`,
    );
    expect(reader.editAccess).toBe("none");
    expect(reader.draft).toBeNull();
    expect(reader.body).toBe(first.body);
    expect(reader.resources.map(({ path }) => path).toSorted()).toEqual(
      firstPaths,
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
    await expect(page.getByText("Approvals", { exact: true })).toBeVisible(
      ready,
    );
    await page
      .getByRole("button", { name: "Compare line by line", exact: true })
      .click(ready);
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
    await openSkillText(page);
    await file("approvals.md").press("Delete", ready);
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);
    await expect
      .poll(async () => await pathsOf("?state=draft"), ready)
      .not.toContain(RENAMED_FILE);
    expect(await pathsOf()).toEqual(secondPaths);

    // An intern can neither publish the draft nor give it up.
    const intern = await ownOrganization.addMember("intern", "intern");
    const { copyVersion } = await readSkill("?state=draft");
    const waiting = await pathsOf("?state=draft");
    const attempts: (ApiCall & { call: string })[] = [
      {
        call: "the publication of an intern",
        method: "POST",
        path: `/skills/${skillId}/publish`,
        data: { expectedCopyVersion: copyVersion },
      },
      {
        call: "the draft an intern discards",
        method: "DELETE",
        path: `/skills/${skillId}/draft`,
        data: { expectedCopyVersion: copyVersion },
      },
    ];
    for (const { call, ...attempt } of attempts) {
      expectRefused({
        call,
        answer: await apiAnswer(intern, attempt),
        status: 403,
      });
    }
    expect(
      await pathsOf("?state=draft"),
      "the draft is as it was before the intern tried",
    ).toEqual(waiting);
    expect(await pathsOf()).toEqual(secondPaths);

    const discards = await loseFirstReply(page, {
      method: "DELETE",
      path: `/v1/skills/${skillId}/draft`,
    });
    if (EXPECTS_DEV_RUNTIME) {
      browserErrors.expectCaptured(
        /Network error\. Please check your internet connection and try again\.[\s\S]*at async writeSkillCopy\b/u,
      );
    }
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
    expect(discards, "the second press asks again").toHaveLength(2);
    await expect(file("approvals.md")).toBeVisible(ready);
    await page.goto(skillPath, { waitUntil: "commit" });
    await openSkillText(page);
    await expect(file("approvals.md")).toBeVisible(ready);
    expect((await readSkill("?state=draft")).draft).toBeNull();
    expect(await pathsOf()).toEqual(secondPaths);
  },
);
