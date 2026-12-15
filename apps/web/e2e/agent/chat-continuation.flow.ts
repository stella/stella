import { expect } from "@playwright/test";
import * as v from "valibot";

import {
  RESOURCE_TYPE,
  resourceRef,
  toChatResourceHref,
} from "@stll/api-contract";
import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { toSafeId } from "@stll/api-contract/safe-id";

import { apiGet } from "../helpers/api";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import type { DriveScriptContext } from "./drive-context";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

type ContinuationOptions = Pick<DriveScriptContext, "page"> &
  Partial<Pick<DriveScriptContext, "snap" | "measureAction">>;

const runChatContinuation = async ({
  page,
  snap,
  measureAction,
}: ContinuationOptions) => {
  v.parse(
    v.object({ mockAnswers: v.literal(true) }),
    await apiGet(page.request, "/organization-settings/ai-availability"),
  );
  const matter = await createTestWorkspace(page.request, "Nordwind");
  try {
    await page.goto(`/chat/workspaces/${matter.id}/new`, {
      waitUntil: "commit",
    });
    const composer = page.locator('[role="textbox"][contenteditable="true"]');
    await expect(composer).toBeVisible(ready);
    await composer.fill(MOCK_CHAT_PROMPT.twoQuestions);
    await page.getByRole("button", { name: "Send message" }).click();

    const log = page.getByRole("log");
    const submit = log.getByRole("button", { name: "Submit answers" });
    const input = log.getByPlaceholder("Your answer");
    await expect(submit).toBeVisible(ready);
    const thread = page.url();
    // Require the persisted reference to differ from the streamed token.
    // Two cards with identical prefixes would also pass with the old replay floor.
    const threadId = v.parse(
      v.pipe(v.string(), v.uuid()),
      new URL(thread).pathname.split("/").at(-1),
    );
    const [stored] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname ===
            `/v1/chat/threads/${threadId}/messages`,
      ),
      page.reload({ waitUntil: "commit" }),
    ]);
    await expect(submit).toBeVisible(ready);
    await expect(log).toContainText("Which side?");
    expect(await stored.text()).toContain(
      toChatResourceHref({
        type: RESOURCE_TYPE.WORKSPACE,
        resource: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">(matter.id),
        }),
      }),
    );
    await snap?.("pending-after-reload");

    const answer = async () => {
      await input.fill("Buyer");
      const [response] = await Promise.all([
        page.waitForResponse(
          (reply) =>
            reply.request().method() === "POST" &&
            new URL(reply.url()).pathname === "/v1/chat",
        ),
        submit.click(),
      ]);
      expect(response.ok()).toBe(true);
      expect(await response.text()).toContain("#stella-workspace-ref=mat_1");
      await expect(
        page.getByRole("button", { name: "Stop", exact: true }),
      ).toBeHidden(ready);
    };
    if (measureAction) {
      await measureAction("chat: answer a reloaded question", answer);
    } else {
      await answer();
    }

    for (const step of ["continued", "continued-after-reload"] as const) {
      if (step === "continued-after-reload") {
        await page.reload({ waitUntil: "commit" });
      }
      await expect(log.getByText("Which law?")).toHaveCount(1, ready);
      await expect(log.getByText("Which side?")).toHaveCount(1);
      await expect(log.getByText("Buyer", { exact: true })).toHaveCount(1);
      await expect(input).toBeEditable();
      await expect(input).toHaveValue("");
      await expect(submit).toBeVisible();
      await expect(page).toHaveURL(thread);
      await snap?.(step);
    }
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
  } finally {
    await deleteTestWorkspace(page.request, matter.id);
  }
};

export default runChatContinuation;
