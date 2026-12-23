import * as v from "valibot";

import { MOCK_CHAT_REPLY } from "@stll/api-contract/chat-mock-prompts";

import { apiGet, apiStatus, E2E_API_ORIGIN } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const QUESTION =
  "Summarize the indemnity cap and survival period for the Northwind supply agreement.";

type ThreadShares = ApiOk<"v1/chat/threads/:threadId/shares", "get">;

test(
  "a shared thread can be read by a colleague and closes when sharing stops while open",
  { tag: CORE_WORKFLOW.chatShare },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const sessionResponse = await member.api.get(
      `${E2E_API_ORIGIN}/api/auth/get-session?disableCookieCache=true`,
    );
    expect(sessionResponse.ok()).toBe(true);
    const colleagueSession = v.parse(
      v.object({
        user: v.object({
          name: v.optional(v.nullable(v.string())),
          email: v.pipe(v.string(), v.nonEmpty()),
        }),
      }),
      await sessionResponse.json(),
    );
    const colleagueName =
      colleagueSession.user.name && colleagueSession.user.name.trim().length > 0
        ? colleagueSession.user.name
        : colleagueSession.user.email;

    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible(ready);
    await composer.fill(QUESTION);
    await page.getByRole("button", { name: "Send message" }).click(ready);
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);

    const threadId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    expect(threadId).toMatch(/^[0-9a-f-]{36}$/u);
    const transcript = page.getByRole("log");
    await expect(transcript.getByRole("button", { name: "Retry" })).toBeVisible(
      ready,
    );

    // Before sharing, the colleague has no access to the thread.
    expect(
      await apiStatus(member.api, `/chat/threads/${threadId}/messages`),
    ).toBeGreaterThanOrEqual(400);

    await page.getByRole("button", { name: "Share", exact: true }).click(ready);
    const dialog = page.getByRole("dialog", { name: "Share this chat" });
    await expect(dialog).toBeVisible(ready);
    const picker = dialog.getByRole("combobox", { name: "Add a colleague" });
    await picker.click(ready);
    await picker.fill(colleagueName);
    await page.getByRole("option", { name: colleagueName }).click(ready);
    await dialog
      .getByRole("button", { name: "Share", exact: true })
      .click(ready);

    const confirm = page.getByRole("dialog", { name: "Share the whole chat?" });
    await expect(confirm).toBeVisible(ready);
    await confirm
      .getByRole("button", { name: "Share", exact: true })
      .click(ready);
    await expect(dialog).toBeVisible(ready);
    await expect(dialog.getByText(colleagueName, { exact: true })).toBeVisible(
      ready,
    );
    await dialog
      .getByRole("button", { name: "Done", exact: true })
      .click(ready);
    await expect(dialog).toBeHidden(ready);

    const readShares = async () =>
      await apiGet<ThreadShares>(request, `/chat/threads/${threadId}/shares`);
    expect((await readShares()).participants).toEqual([
      expect.objectContaining({
        userId: member.userId,
        role: "view",
      }),
    ]);

    const colleagueContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await member.api.storageState(),
    });
    const stopWatching = watchColleague(colleagueContext);
    const colleague = await colleagueContext.newPage();
    const detachErrors = browserErrors.trackPage(colleague);
    try {
      await colleague.goto(`/chat/${threadId}`, { waitUntil: "commit" });
      const colleagueTranscript = colleague.getByRole("log");
      await expect(colleagueTranscript.getByText(QUESTION)).toBeVisible(ready);
      await expect(
        colleagueTranscript.locator("p").filter({ hasText: MOCK_CHAT_REPLY }),
      ).toBeVisible(ready);
      await expect(
        colleague.getByText(/You can read this chat\./u),
      ).toBeVisible(ready);

      await colleague.reload({ waitUntil: "commit" });
      await expect(colleagueTranscript.getByText(QUESTION)).toBeVisible(ready);

      // Stop sharing while the colleague still has the thread open.
      await page
        .getByRole("button", { name: "Shared", exact: true })
        .click(ready);
      await expect(dialog).toBeVisible(ready);
      await dialog
        .getByRole("button", {
          name: `Remove access for ${colleagueName}`,
          exact: true,
        })
        .click(ready);
      await expect(
        dialog.getByText("Only you can see this chat.", { exact: true }),
      ).toBeVisible(ready);
      await dialog
        .getByRole("button", { name: "Done", exact: true })
        .click(ready);

      await expect(
        colleague.getByRole("status").filter({
          hasText: "This chat is no longer shared with you.",
        }),
        "colleague open view must announce that sharing ended",
      ).toBeVisible(ready);
      await colleague.reload({ waitUntil: "commit" });
      await expect(
        colleague.getByRole("status").filter({
          hasText: "This chat is no longer shared with you.",
        }),
        "colleague open view must announce that sharing ended",
      ).toBeVisible(ready);
      await expect(colleague.getByText(QUESTION)).toHaveCount(0);
      expect(
        await apiStatus(member.api, `/chat/threads/${threadId}/messages`),
      ).toBeGreaterThanOrEqual(400);

      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByRole("button", { name: "Share", exact: true }),
      ).toBeVisible(ready);
      expect((await readShares()).participants).toEqual([]);
    } finally {
      stopWatching();
      detachErrors();
      await colleagueContext.close();
    }
  },
);
