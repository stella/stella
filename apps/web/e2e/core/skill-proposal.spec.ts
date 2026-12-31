import { panic } from "better-result";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import { apiGet, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSkillText } from "../helpers/skill-page";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const SKILL_NAME = "Indemnity Review Checklist";
const INITIAL_BODY = "Check indemnity caps and survival clauses.";
const BASE_EDIT_BODY =
  "Check indemnity caps, survival clauses, and consequential loss exclusions.";
const NEWER_EDIT = "consequential loss exclusions";
const PROPOSED_RULE = "Always flag VERIFY-PROPOSED-RULE-V2.";
const PROPOSAL_SUMMARY = "Add cap threshold rule";

test(
  "a colleague's skill proposal survives a base change, publishes, and is used in the next chat",
  { tag: CORE_WORKFLOW.skillProposal },
  async ({ colleague, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const created = await apiWrite(request, {
      method: "post",
      path: "v1/skills",
      body: {
        name: SKILL_NAME,
        description: "Checklist for commercial indemnity clauses.",
        scope: "team",
        body: INITIAL_BODY,
      },
    });
    const draft = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `/skills/${created.id}?state=draft`,
    );
    await apiWrite(request, {
      method: "post",
      path: "v1/skills/:skillId/publish",
      params: { skillId: created.id },
      body: { expectedCopyVersion: draft.copyVersion },
    });

    // Colleague submits a change proposal against the initial published revision.
    await apiWrite(colleague.api, {
      method: "post",
      path: "v1/skills/:skillId/proposals",
      params: { skillId: created.id },
      body: {
        submitRule: PROPOSED_RULE,
        summary: PROPOSAL_SUMMARY,
      },
    });

    // Interruption: base instructions change and publish while the proposal is in review.
    const beforePatch = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `/skills/${created.id}?state=draft`,
    );
    await apiWrite(request, {
      method: "patch",
      path: "v1/skills/:skillId",
      params: { skillId: created.id },
      body: {
        body: BASE_EDIT_BODY,
        expectedCopyVersion: beforePatch.copyVersion,
      },
    });
    const patchedDraft = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `/skills/${created.id}?state=draft`,
    );
    await apiWrite(request, {
      method: "post",
      path: "v1/skills/:skillId/publish",
      params: { skillId: created.id },
      body: { expectedCopyVersion: patchedDraft.copyVersion },
    });

    const openWaitingProposal = async () => {
      await page.getByRole("button", { name: /^Proposals\b/u }).click(ready);
      // The open proposal carries the same title above its text.
      await page
        .getByRole("listitem")
        .getByText(PROPOSAL_SUMMARY, { exact: true })
        .click(ready);
    };
    const instructions = page.getByRole("region", { name: "Markdown source" });
    await page.goto(`/knowledge/tools/skills/${created.id}`, {
      waitUntil: "commit",
    });
    await openSkillText(page);
    await openWaitingProposal();

    // Update to current base before publishing. The proposal keeps its own
    // text, so the comparison now shows the newer edit it would take out.
    const updateBase = page.getByRole("button", {
      name: "Update to current version",
      exact: true,
    });
    await expect(updateBase).toBeVisible(ready);
    await expect(instructions).toContainText("VERIFY-PROPOSED-RULE-V2", ready);
    await expect(instructions).not.toContainText(NEWER_EDIT);
    await updateBase.click(ready);
    await expect(
      instructions,
      "the review shows the newer edit the proposal would take out",
    ).toContainText(NEWER_EDIT, ready);

    // The author adds the newer edit; the reviewer comes back to the revision.
    const { items: proposals } = await apiGet<
      ApiOk<"v1/skills/:skillId/proposals", "get">
    >(request, `/skills/${created.id}/proposals`);
    const proposalId =
      proposals.at(0)?.id ?? panic("The submitted proposal is not listed");
    const inReview = await apiGet<
      ApiOk<"v1/skills/:skillId/proposals/:proposalId", "get">
    >(colleague.api, `/skills/${created.id}/proposals/${proposalId}`);
    expect(inReview.baseBody).toContain(NEWER_EDIT);
    await apiWrite(colleague.api, {
      method: "patch",
      path: "v1/skills/:skillId/proposals/:proposalId",
      params: { skillId: created.id, proposalId },
      body: {
        body: `${BASE_EDIT_BODY}\n\n${PROPOSED_RULE}\n`,
        expectedUpdatedAt: inReview.updatedAt,
      },
    });
    await page.reload({ waitUntil: "commit" });
    await openWaitingProposal();
    await expect(instructions).toContainText(NEWER_EDIT, ready);
    await expect(updateBase).toHaveCount(0);

    const accept = page.getByRole("button", {
      name: "Accept",
      exact: true,
    });
    await expect(accept).toBeEnabled(ready);
    const [reviewResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new RegExp(
            `/v1/skills/${created.id}/proposals/[^/]+/review$`,
            "u",
          ).test(new URL(res.url()).pathname.replace(/\/$/u, "")),
        ready,
      ),
      accept.click(ready),
    ]);
    expect(reviewResponse.ok()).toBe(true);
    // Accepting closes the proposal view and loads the published body into the editor.
    await expect(accept).toBeHidden(ready);
    await expect(
      instructions,
      "accepted skill proposal must be published into the skill body",
    ).toContainText("VERIFY-PROPOSED-RULE-V2", ready);
    await expect(instructions).toContainText(NEWER_EDIT);

    const stored = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `/skills/${created.id}`,
    );
    expect(
      stored.body,
      "accepted skill proposal must be published into the skill body",
    ).toContain("VERIFY-PROPOSED-RULE-V2");
    expect(stored.body, "the newer edit stays in the skill").toContain(
      NEWER_EDIT,
    );

    // Next chat uses the newly published skill version.
    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible(ready);
    await composer.click(ready);
    await page.keyboard.press("/");
    await page.getByRole("menuitem", { name: SKILL_NAME }).click(ready);
    await page.keyboard.type(` ${MOCK_CHAT_PROMPT.verifySkillVersion}`);
    await page.getByRole("button", { name: "Send message" }).click(ready);

    const transcript = page.getByRole("log");
    await expect(
      transcript.getByText(
        "Applied the published rule: VERIFY-PROPOSED-RULE-V2.",
      ),
    ).toBeVisible(ready);

    const auditQuery = new URLSearchParams({
      action: AUDIT_ACTION.ACCESS,
      resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      resourceId: created.id,
    });
    await expect
      .poll(async () => {
        const audit = await apiGet<ApiOk<"v1/audit-logs", "get">>(
          request,
          `/audit-logs?${auditQuery}`,
        );
        return audit.items.length;
      }, ready)
      .toBe(1);
  },
);
