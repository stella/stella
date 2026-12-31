import { MOCK_CHAT_REPLY } from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiGet } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const OWNER = "Milan Doubek";
const COLLEAGUE = "Irena Kalina";
const QUESTION =
  "Summarize the indemnity cap and survival period for the Northwind supply agreement.";

const FOLLOW_UP = "When does the survival period begin?";

type ThreadShares = ApiOk<"v1/chat/threads/:threadId/shares", "get">;

test(
  "a shared thread can be read by a colleague and closes when sharing stops while open",
  { tag: CORE_WORKFLOW.chatShare },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await nameSignedInUser(request, OWNER);
    await nameSignedInUser(member.api, COLLEAGUE);

    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: messages.chat.threadPlaceholder,
    });
    await expect(composer).toBeVisible(ready);
    await composer.fill(QUESTION);
    await page
      .getByRole("button", { name: messages.chat.sendPrompt })
      .click(ready);
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);

    const threadId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    expect(threadId).toMatch(/^[0-9a-f-]{36}$/u);
    const transcript = page.getByRole("log");
    await expect(
      transcript.getByRole("button", { name: messages.common.regenerate }),
    ).toBeVisible(ready);

    // Before sharing, the colleague has no access to the thread.
    const expectNoThread = async (call: string) => {
      expectRefused({
        call,
        answer: await apiAnswer(member.api, {
          method: "GET",
          path: `/chat/threads/${threadId}/messages`,
        }),
        status: 404,
        hides: [QUESTION],
      });
    };
    await expectNoThread("the chat before it is shared");

    await page
      .getByRole("button", { name: messages.chat.share.action, exact: true })
      .click(ready);
    const dialog = page.getByRole("dialog", {
      name: messages.chat.share.title,
    });
    await expect(dialog).toBeVisible(ready);
    const picker = dialog.getByRole("combobox", {
      name: messages.chat.share.addPeople,
    });
    await picker.click(ready);
    await picker.fill(COLLEAGUE);
    await page.getByRole("option", { name: COLLEAGUE }).click(ready);
    await dialog
      .getByRole("button", { name: messages.chat.share.action, exact: true })
      .click(ready);

    const confirm = page.getByRole("dialog", {
      name: messages.chat.share.confirmTitle,
    });
    await expect(confirm).toBeVisible(ready);
    await confirm
      .getByRole("button", { name: messages.chat.share.action, exact: true })
      .click(ready);
    await expect(dialog).toBeVisible(ready);
    await expect(dialog.getByText(COLLEAGUE, { exact: true })).toBeVisible(
      ready,
    );
    await dialog
      .getByRole("button", { name: messages.common.done, exact: true })
      .click(ready);
    await expect(dialog).toBeHidden(ready);

    // Send in the same mounted conversation, before any navigation or reload.
    await composer.fill(FOLLOW_UP);
    await page
      .getByRole("button", { name: messages.chat.sendPrompt })
      .click(ready);
    await expect(
      transcript.locator("p").filter({ hasText: MOCK_CHAT_REPLY }),
    ).toHaveCount(2, ready);

    const readShares = async () =>
      await apiGet<ThreadShares>(request, `/chat/threads/${threadId}/shares`);
    expect((await readShares()).participants).toEqual([
      expect.objectContaining({
        userId: member.userId,
        role: "view",
      }),
    ]);

    const colleagueBrowser = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(colleagueBrowser.context);
    const colleague = colleagueBrowser.page;
    try {
      await colleague.goto(`/chat/${threadId}`, { waitUntil: "commit" });
      const colleagueTranscript = colleague.getByRole("log");
      await expect(colleagueTranscript.getByText(QUESTION)).toBeVisible(ready);
      await expect(colleagueTranscript.getByText(FOLLOW_UP)).toBeVisible(ready);
      await expect(
        colleagueTranscript.locator("p").filter({ hasText: MOCK_CHAT_REPLY }),
      ).toHaveCount(2, ready);
      await expect(
        colleague.getByText(
          messages.chat.share.readerFooter.replace("{name}", () => OWNER),
          { exact: true },
        ),
      ).toBeVisible(ready);

      await colleague.reload({ waitUntil: "commit" });
      await expect(colleagueTranscript.getByText(QUESTION)).toBeVisible(ready);

      // Stop sharing while the colleague still has the thread open.
      await page
        .getByRole("button", { name: messages.chat.share.shared, exact: true })
        .click(ready);
      await expect(dialog).toBeVisible(ready);
      await dialog
        .getByRole("combobox", {
          name: messages.chat.share.roleFor.replace("{name}", () => COLLEAGUE),
          exact: true,
        })
        .click(ready);
      await page
        .getByRole("option", { name: messages.common.removeAccess })
        .click(ready);
      await expect(
        dialog.getByText(messages.chat.share.onlyYou, { exact: true }),
      ).toBeVisible(ready);
      await dialog
        .getByRole("button", { name: messages.common.done, exact: true })
        .click(ready);

      await expect(
        colleague.getByRole("status").filter({
          hasText: messages.chat.noLongerAvailable,
        }),
        "colleague open view must announce that sharing ended",
      ).toBeVisible(ready);
      await colleague.reload({ waitUntil: "commit" });
      await expect(
        colleague.getByRole("status").filter({
          hasText: messages.chat.noLongerAvailable,
        }),
        "colleague open view must announce that sharing ended",
      ).toBeVisible(ready);
      await expect(colleague.getByText(QUESTION)).toHaveCount(0);
      await expectNoThread("the chat after sharing ended");

      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByRole("button", {
          name: messages.chat.share.action,
          exact: true,
        }),
      ).toBeVisible(ready);
      expect((await readShares()).participants).toEqual([]);
    } finally {
      stopWatching();
      await colleagueBrowser.close();
    }
  },
);
