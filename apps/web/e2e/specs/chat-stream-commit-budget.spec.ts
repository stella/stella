import { MOCK_AI_STREAM_KIND_MARKERS } from "@stll/api-contract/chat-mock-prompts";

import type { StreamChunkKind } from "../../src/features/chat/stream-chunk-commit-budget";
import { STREAM_CHUNK_COMMIT_BUDGET } from "../../src/features/chat/stream-chunk-commit-budget";
import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { RENDER_COMMIT_COUNT_GLOBAL } from "../../src/lib/render-storm-canary";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";

// Oracle `chat.render.stream-commits-bounded`, on the running app: for every
// kind of chunk the thread page budgets, the mock model streams that kind as
// a few hundred tiny deltas a few milliseconds apart, and the
// page's commit rate while the response streams stays within the kind's
// budget. The dev-only render-storm canary counts every commit of the app
// (`RENDER_COMMIT_COUNT_GLOBAL`); a production build has no counter, so
// there the spec does not run. Storms themselves are the storm watch's
// (apps/web/e2e/helpers/storm-watch.ts), on every spec. A subagent's run and its status steps stream
// inside the server's tool call, so the page sees none of their deltas.

const KINDS = Object.keys(STREAM_CHUNK_COMMIT_BUDGET).filter(
  (kind): kind is StreamChunkKind => kind in STREAM_CHUNK_COMMIT_BUDGET,
);

/** A kind's run waits on the user instead of answering: the ask-user card. */
const WAITS_ON_USER = {
  reasoning: false,
  status: false,
  subagent: false,
  text: false,
  "tool-input": true,
  "tool-output": false,
} as const satisfies Record<StreamChunkKind, boolean>;

for (const kind of KINDS) {
  const { commitsPerSecond: budget, streams } =
    STREAM_CHUNK_COMMIT_BUDGET[kind];

  test(`the thread page commits at a bounded rate while ${kind} streams`, async ({
    page,
  }) => {
    test.skip(!EXPECTS_DEV_RUNTIME, "The commit counter is dev-only.");

    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await composer.click();
    await composer.pressSequentially("Start this test thread");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page).toHaveURL(
      /\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );
    const transcript = page.getByRole("log");
    await expect(
      transcript.getByRole("button", { name: messages.common.regenerate }),
    ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });

    // The measured turn streams inside the settled thread route.
    const threadComposer = page.locator(
      '[role="textbox"][contenteditable="true"]',
    );
    await threadComposer.click();
    await threadComposer.pressSequentially(MOCK_AI_STREAM_KIND_MARKERS[kind]);

    const readCommits = async () =>
      await page.evaluate((key) => {
        const counted: unknown = Reflect.get(globalThis, key);
        return typeof counted === "number" ? counted : 0;
      }, RENDER_COMMIT_COUNT_GLOBAL);
    const commitsBefore = await readCommits();
    const startedAt = Date.now();
    const streamed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/v1/chat",
    );
    await page.getByRole("button", { name: "Send message" }).click();

    // These finite fixtures may finish before a browser observes Stop.
    // Measure their actual SSE delivery instead of requiring that transient UI.
    expect(await (await streamed).finished()).toBeNull();
    const stop = page.getByRole("button", { name: "Stop" });
    await expect(stop).toHaveCount(0, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
    });
    if (WAITS_ON_USER[kind]) {
      await expect(
        transcript.getByRole("button", { name: "Submit answers" }),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
    } else {
      // The initial reply already has one Regenerate action. The second proves the
      // browser processed this turn's terminal before sampling its commits.
      await expect(
        transcript.getByRole("button", { name: messages.common.regenerate }),
      ).toHaveCount(2);
      await expect(
        transcript.getByRole("button", { name: "Resend" }),
      ).toHaveCount(0);
    }
    const commits = (await readCommits()) - commitsBefore;
    const seconds = (Date.now() - startedAt) / 1000;
    const detail = `chat.render.stream-commits-bounded: ${String(commits)} commits in ${seconds.toFixed(1)} s while ${streams} streamed`;
    expect(commits / seconds, detail).toBeLessThanOrEqual(budget);
  });
}
