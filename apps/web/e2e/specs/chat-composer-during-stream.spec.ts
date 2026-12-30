import { panic } from "better-result";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { CORE_WORKFLOW } from "../core/workflows";
import { ROUTE_ERROR_HEADING } from "../helpers/app-shell";
import { expectSavedTextTurns } from "../helpers/chat-history";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

// The seeded e2e user (test@stella.dev) is an org owner whose org has NO
// usage_entitlements row — the dark-launch default every production org
// starts in. We deliberately do not create an entitlement here: regressions
// that only surface in that default state must fail this spec.
test(
  "a draft typed during streaming sends once after Stop and survives reload",
  { tag: CORE_WORKFLOW.sendAfterStop },
  async ({ page }) => {
    // A route is ready when its UI is ready, not when every cold Vite resource
    // has fired the browser load event. Commit the document, then synchronize on
    // the composer below.
    await page.goto("/chat", { waitUntil: "commit" });

    // Route error boundary heading (apps/web/src/components/route-components.tsx,
    // title routeError.title). Checked after every step below; declared
    // once so the assertions read the same way each time.
    const errorBoundary = page.getByRole("heading", {
      name: ROUTE_ERROR_HEADING,
    });

    // The composer's contenteditable carries an explicit role and
    // aria-label (chat-editor-provider editorProps); the name filter
    // keeps the locator unique even when other textbox-role editors
    // (e.g. folio) are mounted.
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    // First locator after navigation: a cold Vite dev server compiles the
    // chat route chunk on demand, which can exceed the default 10s expect
    // timeout on a fresh CI runner (see playwright.config.ts).
    await expect(composer).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(errorBoundary).toHaveCount(0);

    await composer.click();
    const opening = "Summarize the notice provisions.";
    await composer.pressSequentially(opening);

    await page.getByRole("button", { name: "Send message" }).click();

    // Sending from /chat fires the request and navigates to the new
    // thread (apps/web/src/routes/_protected.chat/index.tsx:389); the
    // thread id is a client-generated uuidv7.
    // The thread-creation request + client nav can exceed the default 10s expect
    // timeout on a cold CI runner — the same headroom the waits below use.
    await expect(page).toHaveURL(
      /\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );

    const thread = new URL(page.url()).pathname;
    const transcript = page.getByRole("log");
    await expect(
      transcript.getByRole("button", { name: messages.common.regenerate }),
    ).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    // New-thread navigation settles after its first response, so exercise the
    // overlap on a second turn inside the stable thread route. The editor's
    // suggested-follow-up label is dynamic after a response; role and
    // contenteditable identify the same composer without coupling to that copy.
    const threadComposer = page.locator(
      '[role="textbox"][contenteditable="true"]',
    );
    await threadComposer.click();
    await threadComposer.pressSequentially(MOCK_CHAT_PROMPT.continuous);
    await page.getByRole("button", { name: "Send message" }).click();

    const stopButton = page.getByRole("button", { name: "Stop", exact: true });
    await expect(stopButton).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    const answer = transcript.getByText("This mock reply streams back", {
      exact: false,
    });
    await expect(answer).toBeVisible();
    const beforeTyping = (await answer.textContent()) ?? "";

    // The provider keeps emitting while keystrokes exercise chunk-driven renders.
    const draftText = "Which deadlines apply to the buyer?";
    await threadComposer.click();
    await threadComposer.pressSequentially(draftText, { delay: 30 });
    await expect(threadComposer).toContainText(draftText);
    await expect(stopButton).toBeVisible();
    await expect(answer).not.toHaveText(beforeTyping);

    await stopButton.click();
    await expect(stopButton).toBeHidden({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(transcript).toContainText("Stopped");

    // The draft typed during streaming must have survived every re-render the
    // stream chunks triggered along the way.
    await expect(threadComposer).toContainText(draftText);

    // Every ChatErrorMessage variant renders a "Resend" button
    // (apps/web/src/components/chat/chat-thread-messages.tsx:329-340);
    // zero of them means the turn ended without a stream error.
    await expect(
      transcript.getByRole("button", { name: "Resend" }),
    ).toHaveCount(0);
    await expect(errorBoundary).toHaveCount(0);

    // A draft can survive every render while Send still holds stale text.
    // Send exactly what survived Stop, without refilling the editor.
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await page.getByRole("button", { name: "Send message" }).click(ready);
    const followup = transcript.locator("[data-chat-turn-id]").filter({
      has: page.getByText(draftText, { exact: true }),
    });
    const finished = followup.getByRole("button", {
      name: messages.common.regenerate,
    });
    await expect(finished).toBeVisible(ready);
    expect(new URL(page.url()).pathname).toBe(thread);
    const questions = [opening, MOCK_CHAT_PROMPT.continuous, draftText];
    const saved = await expectSavedTextTurns(page.request, thread, questions);
    const stopped = saved.at(-3) ?? panic("Missing stopped answer");
    await expect(answer).toHaveText(stopped.text, ready);
    const reply = saved.at(-1) ?? panic("Missing follow-up answer");
    await expect(followup).toContainText(reply.text, ready);

    await page.reload({ waitUntil: "commit" });
    await expect(finished).toBeVisible(ready);
    expect(new URL(page.url()).pathname).toBe(thread);
    await expect(followup).toContainText(reply.text, ready);
    await expect(answer).toHaveText(stopped.text, ready);
    const reopened = await expectSavedTextTurns(
      page.request,
      thread,
      questions,
    );
    expect(reopened).toEqual(saved);
  },
);

const STREAMED_TOOL_ARGS_PROMPT = `${MOCK_CHAT_PROMPT.createDocument}, ${MOCK_CHAT_PROMPT.streamToolArguments}`;

test("a streamed tool input does not re-render the page per delta", async ({
  page,
}) => {
  await page.goto("/chat", { waitUntil: "commit" });
  const composer = page.getByRole("textbox", { name: /type your question/iu });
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
  ).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  // The second turn streams inside the settled thread route, as in the test
  // above.
  const threadComposer = page.locator(
    '[role="textbox"][contenteditable="true"]',
  );
  await threadComposer.click();
  await threadComposer.pressSequentially(STREAMED_TOOL_ARGS_PROMPT);
  await page.getByRole("button", { name: "Send message" }).click();

  // The whole input arrived: the compiled draft opens in the inspector and
  // the continuation answers. A page that commits once per delta exceeds the
  // tool-input commit budget that chat-stream-commit-budget.spec.ts holds.
  await expect(
    page.getByRole("textbox", { name: /chat about or edit Mutual NDA/iu }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  await expect(
    transcript.getByText("The draft is open in the panel"),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  await expect(transcript.getByRole("button", { name: "Resend" })).toHaveCount(
    0,
  );
});
