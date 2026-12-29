import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiGet, apiPost } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const { lawSuggestions } = messages.settings.organization;

const PROTECTED_TERM = "Kestrel Holdings";
const VERIFIED_REPLY = "Anonymized request verified with no protected name.";

test(
  "an organization anonymization term masks chat requests and model unavailability surfaces cleanly",
  { tag: CORE_WORKFLOW.aiSettings },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

    // Law suggestions need the organization's own AI key, or members'
    // computers: without either the switch says so and the server refuses to
    // turn it on.
    await apiPost(request, "/organization-settings/desktop-ai-actions", {
      policy: "off",
    });
    await page.goto("/settings/organization/models", { waitUntil: "commit" });
    const lawRule = page.getByRole("button", {
      name: `${lawSuggestions.title} ${messages.knowledge.mcp.off}`,
      exact: true,
    });
    await expect(lawRule).toHaveAttribute("aria-expanded", "false", ready);
    await lawRule.click();
    const lawSwitch = page.getByRole("switch", { name: lawSuggestions.title });
    await expect(lawSwitch).toBeVisible(ready);
    await expect(lawSwitch).toBeDisabled();
    await expect(
      page.getByText(lawSuggestions.unavailable, { exact: true }),
    ).toBeVisible();
    expectRefused({
      call: "turning on law suggestions without a key or computers",
      answer: await apiAnswer(request, {
        method: "POST",
        path: "/organization-settings/law-suggestions",
        data: { enabled: true },
      }),
      status: 403,
    });
    const aiConfig = await apiGet<
      ApiOk<"v1/organization-settings/ai-config", "get">
    >(request, "/organization-settings/ai-config");
    expect(aiConfig.lawSuggestions).toEqual({
      enabled: false,
      available: false,
      writer: null,
      usedUpToday: null,
    });

    await page.goto("/settings/organization/anonymization", {
      waitUntil: "commit",
    });
    const termInput = page.getByPlaceholder("Name or word", { exact: true });
    await expect(termInput).toBeVisible(ready);
    await termInput.fill(PROTECTED_TERM);
    await page.getByRole("button", { name: "Add", exact: true }).click(ready);
    await expect(page.getByText(PROTECTED_TERM, { exact: true })).toBeVisible(
      ready,
    );

    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText(PROTECTED_TERM, { exact: true })).toBeVisible(
      ready,
    );

    const blacklist = await apiGet<
      ApiOk<"v1/organization-settings/anonymization-blacklist", "get">
    >(request, "/organization-settings/anonymization-blacklist");
    expect(
      blacklist.entries.some(({ canonical }) => canonical === PROTECTED_TERM),
    ).toBe(true);

    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible(ready);

    const anonymizedToggle = page.getByRole("button", {
      name: "Anonymized AI mode",
    });
    await anonymizedToggle.click(ready);
    await expect(anonymizedToggle).toHaveAttribute("aria-pressed", "true");

    await composer.click(ready);
    await composer.pressSequentially(
      `Review the obligations of ${PROTECTED_TERM}. ${MOCK_CHAT_PROMPT.checkAnonymizedRequest}`,
    );

    await page.getByRole("button", { name: "Send message" }).click(ready);
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);
    const threadId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    expect(threadId).toMatch(/^[0-9a-f-]{36}$/u);

    const transcript = page.getByRole("log");
    await expect(
      transcript.getByText(VERIFIED_REPLY),
      "anonymized chat must not leak protected term",
    ).toBeVisible(ready);
    await expect(transcript.getByText("LEAKED_PROTECTED_NAME")).toHaveCount(0);

    // Interruption: unavailable model error surfaces cleanly with Resend.
    await composer.click(ready);
    await composer.pressSequentially(MOCK_CHAT_PROMPT.modelUnavailable);
    await page.getByRole("button", { name: "Send message" }).click(ready);
    await expect(
      transcript.getByRole("button", { name: "Resend" }),
    ).toBeVisible(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(transcript.getByText(VERIFIED_REPLY)).toBeVisible(ready);

    const history = await apiGet<
      ApiOk<"v1/chat/threads/:threadId/messages", "get">
    >(request, `/chat/threads/${threadId}/messages`);
    const textOf = (author: "assistant" | "user") =>
      history.messages
        .filter(({ role }) => role === author)
        .flatMap(({ parts }) =>
          parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
        )
        .join("");
    const assistantText = textOf("assistant");
    expect(
      textOf("user"),
      "the stored question keeps the name the person wrote",
    ).toContain(PROTECTED_TERM);
    expect(
      assistantText,
      "anonymized chat must not leak protected term",
    ).toContain(VERIFIED_REPLY);
    expect(assistantText).not.toContain("LEAKED_PROTECTED_NAME");
  },
);
