import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import { apiDelete, apiGet } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const MEMORY_NOTE =
  "Always format case citations using MEMORY-PREF-OSCOLA-STYLE.";

type MemoriesList = ApiOk<"v1/memories", "get">;

test(
  "a saved memory is used in a new chat and stops applying once deleted",
  { tag: CORE_WORKFLOW.memory },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    try {
      await page.goto("/settings/account/memory", { waitUntil: "commit" });
      const input = page.getByRole("textbox", {
        name: "Add a note for the assistant to remember…",
        exact: true,
      });
      await expect(input).toBeVisible(ready);
      await input.fill(MEMORY_NOTE);
      await page.getByRole("button", { name: "Add", exact: true }).click(ready);
      await expect(page.getByText(MEMORY_NOTE, { exact: true })).toBeVisible(
        ready,
      );

      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText(MEMORY_NOTE, { exact: true })).toBeVisible(
        ready,
      );
      const saved = await apiGet<MemoriesList>(request, "/memories");
      expect(saved.items.some(({ content }) => content === MEMORY_NOTE)).toBe(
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
        transcript.getByText("Memory active: MEMORY-PREF-OSCOLA-STYLE."),
      ).toBeVisible(ready);

      // Delete the memory.
      await page.goto("/settings/account/memory", { waitUntil: "commit" });
      await expect(page.getByText(MEMORY_NOTE, { exact: true })).toBeVisible(
        ready,
      );
      const memoryRow = page
        .locator('[data-slot="item-row"], li, [role="listitem"]')
        .filter({ hasText: MEMORY_NOTE })
        .first();
      await memoryRow
        .getByRole("button", { name: "Delete", exact: true })
        .click(ready);
      const confirmDialog = page.getByRole("alertdialog", {
        name: "Delete memory?",
      });
      await expect(confirmDialog).toBeVisible(ready);
      await confirmDialog
        .getByRole("textbox", { name: "Type Delete to confirm" })
        .fill("Delete");
      await confirmDialog
        .getByRole("button", { name: "Delete", exact: true })
        .click(ready);
      await expect(page.getByText(MEMORY_NOTE, { exact: true })).toHaveCount(
        0,
        ready,
      );

      await page.reload({ waitUntil: "commit" });
      await expect(input).toBeVisible(ready);
      await expect(page.getByText(MEMORY_NOTE, { exact: true })).toHaveCount(0);
      const afterDelete = await apiGet<MemoriesList>(request, "/memories");
      expect(
        afterDelete.items.some(({ content }) => content === MEMORY_NOTE),
      ).toBe(false);

      // Verify the deleted memory no longer applies in a new chat.
      await page.goto("/chat", { waitUntil: "commit" });
      await expect(composer).toBeVisible(ready);
      await composer.fill(MOCK_CHAT_PROMPT.checkMemory);
      await page.getByRole("button", { name: "Send message" }).click(ready);
      await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);
      const secondThreadId =
        new URL(page.url()).pathname.split("/").at(-1) ?? "";
      await expect(
        transcript.getByText("No matching memory active."),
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
    } finally {
      const remaining = await apiGet<MemoriesList>(request, "/memories");
      for (const item of remaining.items) {
        if (item.content === MEMORY_NOTE) {
          await apiDelete(request, `/memories/${item.id}`);
        }
      }
    }
  },
);
