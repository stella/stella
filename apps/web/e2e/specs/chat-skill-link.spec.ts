import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import {
  type OutlookAISkillsResponse,
  parseOutlookAISkillsResponse,
} from "@stll/api-contract/outlook-ai";

import { apiDelete, apiGet, apiPost } from "../helpers/api";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

test("a skill link opens a fresh draft and stops selecting the skill after removal", async ({
  page,
  request,
}) => {
  const name = `Lease review ${randomUUID().slice(0, 8)}`;
  const { id } = await apiPost<{ id: string }>(request, "/skills", {
    name,
    scope: "private",
    invocation: "manual",
    description: "Checks a lease.",
    body: "Read the lease and list its deadlines.",
  });
  const path = `/skills/${id}`;
  const composer = page.getByRole("textbox", { name: /type your question/iu });
  const open = async (choice: string) => {
    await page.goto(`/chat/new?skill=${choice}`, { waitUntil: "commit" });
    await expect(page).toHaveURL(/\/chat\/[a-f0-9-]{36}$/u, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(composer).toBeVisible();
    await expect(composer).toHaveText("");
  };
  let link: string;
  try {
    const { copyVersion } = await apiGet<{ copyVersion: string }>(
      request,
      `${path}?state=draft`,
    );
    await apiPost(request, `${path}/publish`, {
      expectedCopyVersion: copyVersion,
    });
    const { skills } = await apiGet<OutlookAISkillsResponse>(
      request,
      "/ai/email-skills",
    );
    link =
      skills.find((item) => item.installedId === id)?.chat.id ??
      panic("Missing skill choice");
    await open(link);
    await expect(
      page.getByRole("heading", { name, exact: true }),
    ).toBeVisible();
  } finally {
    await apiDelete(request, path);
  }
  const first = page.url();
  const response = page.waitForResponse((reply) => {
    const url = new URL(reply.url());
    return (
      reply.request().method() === "GET" &&
      url.pathname === "/v1/ai/email-skills" &&
      url.searchParams.get("purpose") === "chat"
    );
  });
  await open(link);
  const menu = await response;
  expect(menu.status()).toBe(200);
  const parsed = parseOutlookAISkillsResponse(await menu.json());
  const choices = parsed.success
    ? parsed.output.skills
    : panic("Invalid chat menu");
  expect(
    choices.some((item) => item.installedId === id || item.chat.id === link),
  ).toBe(false);
  expect(page.url()).not.toBe(first);
  await expect(
    page.locator('[data-slot="chat-active-skill-intro"]'),
  ).toHaveCount(0);
  await expect(
    page.getByText(
      "The chat in this link could not be opened, so a new one was started.",
    ),
  ).toBeVisible();
});
