import type { Page } from "@playwright/test";
import * as v from "valibot";

import { apiGet } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  agentLog,
  answers,
  chooseRunOn,
  composer,
  expectRunOn,
  expectTurnsFinished,
  openMessageEdit,
  openNewChat,
  type RunOn,
  send,
  sendEdit,
  setComputerOnline,
  THREAD_URL,
  transcript,
} from "./computer";
import { chatAnswerRanOn, chatTexts, proveLocalRun } from "./evidence";
import { localRunTags } from "./scenarios";

const ON_COMPUTER = {
  place: "computer",
  agent: "codex",
  model: "text",
} as const satisfies RunOn;
const ANSWER = "Lease one is the office lease; lease two is the warehouse.";
const answered = { role: "assistant", text: expect.stringContaining(ANSWER) };

const turnSchema = v.object({ threadId: v.string() });

/** The notice above a chat that needs a cloud model. */
const cloudNotice = (page: Page) =>
  page.getByRole("status").filter({
    hasText: "Add provider credentials to start using AI features.",
  });

test.beforeEach(async ({ request }) => {
  await setComputerOnline(request, true);
  const { available } = await apiGet<
    ApiOk<"v1/organization-settings/ai-availability", "get">
  >(request, "/organization-settings/ai-availability");
  expect(
    available,
    "the API runs with REQUIRE_PERSONAL_AI_KEY=true and the organization has no key",
  ).toBe(false);
});

test(
  "an organization without an AI key chats on the member's computer: first send, reload, next message, edit",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "no-cloud-model",
      harnesses: ["codex"],
      case: "on-its-page",
    }),
  },
  async ({ page, request }) => {
    const log = agentLog("codex");
    const first = "Which leases do we hold? (no cloud model)";
    const second = "Which of them ends first?";
    const edited = "Which of them ends last?";
    const sendButton = page.getByRole("button", { name: "Send message" });

    // A chat in the cloud says what it needs and cannot send.
    await openNewChat(page);
    await chooseRunOn(page, { place: "cloud" });
    await expect(cloudNotice(page)).toBeVisible();
    await composer(page).focus();
    await composer(page).pressSequentially(first);
    await expect(sendButton).toBeDisabled();

    // The same draft goes to the computer once that is where the chat runs.
    await chooseRunOn(page, ON_COMPUTER);
    await expect(cloudNotice(page)).toHaveCount(0);
    await sendButton.click();
    await expect(page).toHaveURL(THREAD_URL, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expectTurnsFinished(page, 1);
    await expect(answers(page, ANSWER)).toBeVisible();

    const thread = new URL(page.url()).pathname;
    await proveLocalRun({
      page,
      agent: "codex",
      log,
      handed: first,
      ranOn: async () => await chatAnswerRanOn(request, thread),
      result: {
        read: async () => await chatTexts(request, thread),
        saved: [{ role: "user", text: first }, answered],
      },
    });

    // On the page that loaded again.
    await expectRunOn(page, ON_COMPUTER);
    await expect(cloudNotice(page)).toHaveCount(0);
    await send(page, second);
    await expectTurnsFinished(page, 2);
    expect(await chatTexts(request, thread)).toEqual([
      { role: "user", text: first },
      answered,
      { role: "user", text: second },
      answered,
    ]);

    await sendEdit(await openMessageEdit(page, second), edited);
    await expect(transcript(page)).toContainText(edited);
    await expectTurnsFinished(page, 2);
    await expect
      .poll(async () => await chatTexts(request, thread), {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      })
      .toEqual([
        { role: "user", text: first },
        answered,
        { role: "user", text: edited },
        answered,
      ]);
    expect(await chatAnswerRanOn(request, thread)).toEqual({
      target: "desktop",
      harness: "codex",
    });
  },
);

test(
  "New chat from the search dialog opens beside the page on the remembered computer and answers there",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "no-cloud-model",
      harnesses: ["codex"],
      case: "beside-a-page",
    }),
  },
  async ({ page, request }) => {
    const log = agentLog("codex");
    const prompt = "Which leases do we hold? (beside a page)";
    // A send is what stella remembers a new chat's place by.
    await openNewChat(page);
    await chooseRunOn(page, ON_COMPUTER);
    await send(page, "Remember this computer");
    await expectTurnsFinished(page, 1);

    await page.goto("/workspaces", { waitUntil: "commit" });
    await expect(page.locator('[data-slot="sidebar"]')).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await page.keyboard.press("ControlOrMeta+k");
    const newChat = page.locator('[data-command-action-id="new-chat"]');
    await expect(newChat).toBeEnabled({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await newChat.click();
    await expect(composer(page)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expectRunOn(page, ON_COMPUTER);
    await expect(cloudNotice(page)).toHaveCount(0);

    const turn = page.waitForRequest(
      (sent) =>
        sent.method() === "POST" && new URL(sent.url()).pathname === "/v1/chat",
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );
    await send(page, prompt);
    const { threadId } = v.parse(turnSchema, (await turn).postDataJSON());
    await expectTurnsFinished(page, 1);
    await expect(page).toHaveURL(/\/workspaces$/u);

    const thread = `/chat/${threadId}`;
    await proveLocalRun({
      page,
      agent: "codex",
      log,
      handed: prompt,
      ranOn: async () => await chatAnswerRanOn(request, thread),
      result: {
        read: async () => await chatTexts(request, thread),
        saved: [{ role: "user", text: prompt }, answered],
      },
    });
  },
);
