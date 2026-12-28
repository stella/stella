import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import { apiGet } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const MEMORY_TEXT =
  "Always format case citations using MEMORY-PREF-OSCOLA-STYLE.";

type MemoriesList = ApiOk<"v1/memories", "get">;

test(
  "a saved memory is used in a new chat and stops applying once deleted",
  { tag: CORE_WORKFLOW.memory },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await page.goto("/settings/account/memory", { waitUntil: "commit" });
    const input = page.getByRole("textbox", {
      name: "Add to memory",
      exact: true,
    });
    await expect(input).toBeVisible(ready);
    await input.fill(MEMORY_TEXT);
    const [createdMemory] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname.replace(/\/$/u, "") === "/v1/memories",
        ready,
      ),
      page.getByRole("button", { name: "Save", exact: true }).click(ready),
    ]);
    expect(createdMemory.ok()).toBe(true);
    await expect(page.getByText(MEMORY_TEXT, { exact: true })).toBeVisible(
      ready,
    );

    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText(MEMORY_TEXT, { exact: true })).toBeVisible(
      ready,
    );
    const saved = await apiGet<MemoriesList>(request, "/memories");
    expect(saved.items.some(({ content }) => content === MEMORY_TEXT)).toBe(
      true,
    );

    // Use the memory in a fresh chat.
    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible(ready);
    await composer.fill(MOCK_CHAT_PROMPT.checkMemory);
    await page.getByRole("button", { name: "Send message" }).click(ready);
    const transcript = page.getByRole("log");
    await expect(
      transcript
        .locator("p")
        .filter({ hasText: "Memory active: MEMORY-PREF-OSCOLA-STYLE." }),
      "saved memory must be injected into a new chat",
    ).toBeVisible(ready);

    // Delete the memory.
    await page.goto("/settings/account/memory", { waitUntil: "commit" });
    await expect(page.getByText(MEMORY_TEXT, { exact: true })).toBeVisible(
      ready,
    );
    const memoryRow = page
      .locator('[data-slot="memory-row"]')
      .filter({ hasText: MEMORY_TEXT })
      .first();
    await memoryRow
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Remove from memory", exact: true })
      .click(ready);
    const confirmDialog = page.getByRole("alertdialog", {
      name: "Delete memory?",
    });
    await expect(confirmDialog).toBeVisible(ready);
    await confirmDialog
      .getByRole("textbox", { name: "Type Delete to confirm" })
      .fill("Delete");
    const [deletedMemory] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "DELETE" &&
          new URL(res.url()).pathname.startsWith("/v1/memories/"),
        ready,
      ),
      confirmDialog
        .getByRole("button", { name: "Delete", exact: true })
        .click(ready),
    ]);
    expect(deletedMemory.ok()).toBe(true);
    await expect(page.getByText(MEMORY_TEXT, { exact: true })).toHaveCount(
      0,
      ready,
    );

    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("button", {
        name: "Start client emails with the answer.",
        exact: true,
      }),
      "the reloaded empty list offers an example again",
    ).toBeVisible(ready);
    await expect(page.getByText(MEMORY_TEXT, { exact: true })).toHaveCount(0);
    const afterDelete = await apiGet<MemoriesList>(request, "/memories");
    expect(afterDelete.items).toEqual([]);

    // Verify the deleted memory no longer applies in a new chat.
    await page.goto("/chat", { waitUntil: "commit" });
    await expect(composer).toBeVisible(ready);
    await composer.fill(MOCK_CHAT_PROMPT.checkMemory);
    await page.getByRole("button", { name: "Send message" }).click(ready);
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);
    const secondThreadId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    await expect(
      transcript.locator("p").filter({ hasText: "No matching memory active." }),
    ).toBeVisible(ready);

    const secondHistory = await apiGet<
      ApiOk<"v1/chat/threads/:threadId/messages", "get">
    >(request, `/chat/threads/${secondThreadId}/messages`);
    const secondReply = secondHistory.messages
      .filter(({ role }) => role === "assistant")
      .flatMap(({ parts }) =>
        parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
      )
      .join("");
    expect(secondReply).toContain("No matching memory active.");
  },
);
