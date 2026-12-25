import { panic } from "better-result";

import { apiGet, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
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
  async ({ colleague, page, request }) => {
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
    const openPanel = async () =>
      await page.getByRole("button", { name: /^Proposals\b/u }).click(ready);
    const open = async () => {
      await page.goto(`/knowledge/tools/skills/${skillId}`, {
        waitUntil: "commit",
      });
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
    let lost = 0;
    await page.route(
      (url) => url.pathname.replace(/\/$/u, "") === notesPath,
      async (route) => {
        if (route.request().method() !== "POST" || lost > 0) {
          await route.fallback();
          return;
        }
        lost += 1;
        await route.fetch();
        await route.abort("connectionreset");
      },
    );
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
    await expect(field).toBeHidden(ready);

    // 2. A colleague adds a second note; the owner settles it.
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
    await openPanel();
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
    await openPanel();
    await expect(
      colleagueNote.getByRole("button", { name: "Reopen", exact: true }),
      "a settled note stays settled",
    ).toBeVisible(ready);
    const notes = await readNotes();
    expect(
      notes.map(({ anchorText, body, resolvedAt }) => ({
        anchorText,
        body,
        settled: resolvedAt !== null,
      })),
    ).toEqual([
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
    await openPanel();
    await page
      .getByRole("button", { name: "Suggest improvements", exact: true })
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
  },
);
