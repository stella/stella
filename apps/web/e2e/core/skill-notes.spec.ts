import { panic } from "better-result";

import { apiGet, apiWrite } from "../helpers/api";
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

const SKILL_BODY =
  "Check the notice period first.\n\nThen read the survival clauses.\n";
const PASSAGE = "Check the notice period first.";
const OTHER_PASSAGE = "Then read the survival clauses.";
const NOTE = "Say how long the notice period should be.";
const COLLEAGUE_NOTE = "Which clauses usually survive?";
/** What the test model writes for every text it is asked for. */
const DRAFTED_TEXT = "mock";

test(
  "notes on a skill are kept once, settled, and turned into proposals that leave the skill alone",
  { tag: CORE_WORKFLOW.skillNotes },
  async ({ browserErrors, colleague, ownOrganization, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const { id: skillId } = await apiWrite(request, {
      method: "post",
      path: "v1/skills",
      body: {
        name: "Lease Review Checklist",
        description: "Checklist for office leases.",
        scope: "team",
        body: SKILL_BODY,
      },
    });
    const readSkill = async (state: "" | "?state=draft" = "") =>
      await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
        colleague.api,
        `/skills/${skillId}${state}`,
      );
    const readNotes = async () =>
      (
        await apiGet<ApiOk<"v1/skills/:skillId/comments", "get">>(
          request,
          `/skills/${skillId}/comments`,
        )
      ).items;
    const readProposals = async () =>
      (
        await apiGet<ApiOk<"v1/skills/:skillId/proposals", "get">>(
          request,
          `/skills/${skillId}/proposals`,
        )
      ).items;
    const draft = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `/skills/${skillId}?state=draft`,
    );
    await apiWrite(request, {
      method: "post",
      path: "v1/skills/:skillId/publish",
      params: { skillId },
      body: { expectedCopyVersion: draft.copyVersion },
    });
    const published = (await readSkill()).body;

    // 1. The owner writes a note on a passage. The server keeps it, but its
    // answer is lost: the text stays in the field and is sent again.
    const notesPath = `/v1/skills/${skillId}/comments`;
    const instructions = page.getByRole("region", { name: "Markdown source" });
    const openProposalsFromActions = async () => {
      await page
        .locator('[data-slot="skill-header-controls"]')
        .getByRole("button", { name: "Actions", exact: true })
        .click(ready);
      await page.getByRole("menuitem", { name: "Proposals" }).click(ready);
    };
    const open = async () => {
      await page.goto(`/knowledge/tools/skills/${skillId}`, {
        waitUntil: "commit",
      });
      await openSkillText(page);
      await expect(instructions).toContainText(PASSAGE, ready);
    };
    await open();
    await instructions.getByText(PASSAGE, { exact: true }).click({
      ...ready,
      clickCount: 3,
    });
    await page.getByRole("button", { name: "Note", exact: true }).click(ready);
    const field = page.getByPlaceholder("What is wrong here?");
    await field.fill(NOTE, ready);
    const sent = await loseFirstReply(page, {
      method: "POST",
      path: notesPath,
    });
    if (EXPECTS_DEV_RUNTIME) {
      browserErrors.expectCaptured(
        /Network error\. Please check your internet connection and try again\.[\s\S]*at addComment\b/u,
      );
    }
    const save = page.getByRole("button", { name: "Save", exact: true });
    await save.click(ready);
    await expect.poll(async () => (await readNotes()).length, ready).toBe(1);
    await expect(save).toBeEnabled(ready);
    await expect(field).toHaveValue(NOTE);
    const [kept] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") === notesPath,
        ready,
      ),
      save.click(ready),
    ]);
    expect(kept.ok()).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent.at(0), "a note carries its request key").toBeTruthy();
    expect(sent.at(1), "the second press repeats the same note").toBe(
      sent.at(0),
    );
    await expect(field).toBeHidden(ready);

    // 2. A colleague with edit access adds a second note; the owner settles it.
    const { reviewId } = await apiGet<ApiOk<"v1/skills/:skillId/share", "get">>(
      request,
      `/skills/${skillId}/share`,
    );
    await apiWrite(request, {
      method: "post",
      path: "v1/skills/:skillId/share",
      params: { skillId },
      body: {
        reviewId,
        acknowledged: [],
        changes: [
          {
            granteeType: "user",
            granteeUserId: colleague.userId,
            granteeGroupId: null,
            previous: null,
            tier: "edit",
          },
        ],
      },
    });
    const [ownNote] = await readNotes();
    const revisionId =
      ownNote?.revisionId ?? panic("The note names no published text");
    const start = published.indexOf(OTHER_PASSAGE);
    await apiWrite(colleague.api, {
      method: "post",
      path: "v1/skills/:skillId/comments",
      params: { skillId },
      body: {
        revisionId,
        rangeStart: start,
        rangeEnd: start + OTHER_PASSAGE.length,
        body: COLLEAGUE_NOTE,
      },
    });
    await open();
    await openProposalsFromActions();
    await expect(
      page.getByText(NOTE, { exact: true }),
      "the note sent twice is kept once",
    ).toHaveCount(1, ready);
    const colleagueNote = page
      .getByRole("listitem")
      .filter({ hasText: COLLEAGUE_NOTE });
    await colleagueNote
      .getByRole("button", { name: "Resolve", exact: true })
      .click(ready);
    await expect(
      colleagueNote.getByRole("button", { name: "Reopen", exact: true }),
      "the server settles the note",
    ).toBeVisible(ready);
    await open();
    await openProposalsFromActions();
    await expect(
      colleagueNote.getByRole("button", { name: "Reopen", exact: true }),
      "a settled note stays settled",
    ).toBeVisible(ready);
    const notes = await readNotes();
    expect(
      notes.map(({ anchorText, body, resolvedAt }) => ({
        anchorText: anchorText.trimEnd(),
        body,
        settled: resolvedAt !== null,
      })),
    ).toEqual([
      // Three clicks also take the line ends that follow.
      { anchorText: PASSAGE, body: NOTE, settled: false },
      { anchorText: OTHER_PASSAGE, body: COLLEAGUE_NOTE, settled: true },
    ]);

    // 3. The open note becomes a proposal, and the owner asks for ideas too.
    // Neither changes the skill.
    await page
      .getByRole("button", { name: "Draft a proposal from notes", exact: true })
      .click(ready);
    await expect(
      instructions,
      "the proposal drafted from the notes opens",
    ).toContainText(DRAFTED_TEXT, ready);
    await open();
    await openProposalsFromActions();
    await page
      .getByRole("button", {
        name: "Ask AI to suggest improvements",
        exact: true,
      })
      .click(ready);
    await expect(instructions).toContainText(DRAFTED_TEXT, ready);
    await open();
    const proposals = await readProposals();
    expect(
      proposals.map(({ status, summary }) => ({ status, summary })),
    ).toEqual([
      { status: "draft", summary: DRAFTED_TEXT },
      { status: "draft", summary: DRAFTED_TEXT },
    ]);
    expect((await readSkill()).body, "a proposal leaves the skill alone").toBe(
      published,
    );
    await expect(instructions).not.toContainText(DRAFTED_TEXT);

    // An intern neither adds a note nor publishes the skill.
    const intern = await ownOrganization.addMember("intern", "intern");
    const { copyVersion } = await readSkill("?state=draft");
    const attempts: (ApiCall & { call: string })[] = [
      {
        call: "the note of an intern",
        method: "POST",
        path: `/skills/${skillId}/comments`,
        data: {
          revisionId,
          rangeStart: start,
          rangeEnd: start + OTHER_PASSAGE.length,
          body: NOTE,
        },
      },
      {
        call: "the publication of an intern",
        method: "POST",
        path: `/skills/${skillId}/publish`,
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
      (await readNotes()).map(({ id }) => id),
      "the notes are as they were before the intern tried",
    ).toEqual(notes.map(({ id }) => id));
    expect((await readSkill()).body).toBe(published);
  },
);
