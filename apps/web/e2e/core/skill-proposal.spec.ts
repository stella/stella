import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import { apiGet, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const SKILL_NAME = "Indemnity Review Checklist";
const INITIAL_BODY = "Check indemnity caps and survival clauses.";
const BASE_EDIT_BODY =
  "Check indemnity caps, survival clauses, and consequential loss exclusions.";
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

    await page.goto(`/knowledge/tools/skills/${created.id}`, {
      waitUntil: "commit",
    });
    await page.getByRole("button", { name: /^Proposals\b/u }).click(ready);
    await page.getByText(PROPOSAL_SUMMARY, { exact: true }).click(ready);

    // Update to current base before publishing.
    const updateBase = page.getByRole("button", {
      name: "Update to current version",
      exact: true,
    });
    await expect(updateBase).toBeVisible(ready);
    await updateBase.click(ready);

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
      page.getByRole("region", { name: "Markdown source" }),
      "accepted skill proposal must be published into the skill body",
    ).toContainText("VERIFY-PROPOSED-RULE-V2", ready);

    const stored = await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
      request,
      `/skills/${created.id}`,
    );
    expect(
      stored.body,
      "accepted skill proposal must be published into the skill body",
    ).toContain("VERIFY-PROPOSED-RULE-V2");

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
