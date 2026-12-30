import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { CORE_WORKFLOW } from "../core/workflows";
import { ROUTE_ERROR_HEADING } from "../helpers/app-shell";
import { expectSavedTextTurns } from "../helpers/chat-history";
import { apiJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

test("model picker keeps its help and workspace chrome aligned", async ({
  page,
}) => {
  await page.goto("/chat", { waitUntil: "commit" });
  await page.addStyleTag({
    content: "html::-webkit-scrollbar { width: 15px; }",
  });

  const inspectorRail = page.getByRole("navigation", { name: "Inspector" });
  // The shell first paints a placeholder rail under the same name while the
  // inspector loads; only the real rail carries the top toggle, named for its
  // state (no tabs yet, minimized, open). Measuring across that swap reads a
  // detached rail (a full-viewport gap).
  await expect(
    inspectorRail.getByRole("button", {
      name: /^(Open chat|Show pane|Hide pane)$/u,
    }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  const inspectorInlineEndGap = async () =>
    inspectorRail.evaluate(
      (rail) => window.innerWidth - rail.getBoundingClientRect().right,
    );
  let closedInspectorInlineEndGap = Number.NaN;
  await expect
    .poll(async () => {
      closedInspectorInlineEndGap = await inspectorInlineEndGap();
      return Math.abs(closedInspectorInlineEndGap);
    })
    .toBeLessThanOrEqual(1);

  const modelPicker = page.getByRole("button", { name: "Auto", exact: true });
  await expect(modelPicker).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await modelPicker.click();
  await page.evaluate(() => {
    document.documentElement.style.scrollbarGutter = "stable";
  });
  const documentScrollState = await page.evaluate(() => ({
    gutter: getComputedStyle(document.documentElement).scrollbarGutter,
    overflowY: getComputedStyle(document.documentElement).overflowY,
  }));
  expect(documentScrollState).toEqual({ gutter: "auto", overflowY: "hidden" });
  await expect
    .poll(async () =>
      Math.abs((await inspectorInlineEndGap()) - closedInspectorInlineEndGap),
    )
    .toBeLessThanOrEqual(1);

  const helpTrigger = page
    .getByRole("button", { name: "About reasoning effort" })
    .first();
  await expect(helpTrigger).toBeVisible();

  const verticalCenters = await helpTrigger.evaluate((trigger) => {
    const row = trigger.parentElement;
    if (!(row instanceof HTMLElement)) {
      throw new TypeError(
        "Reasoning-effort help trigger is missing its model row",
      );
    }

    const rowRect = row.getBoundingClientRect();
    const triggerRect = trigger.getBoundingClientRect();
    return {
      row: rowRect.top + rowRect.height / 2,
      trigger: triggerRect.top + triggerRect.height / 2,
    };
  });
  expect(verticalCenters.trigger).toBeCloseTo(verticalCenters.row, 0);

  await helpTrigger.click();
  const helpPopup = page.getByRole("dialog");
  await expect(helpPopup).toContainText(
    "Controls how much reasoning the model uses before answering.",
  );

  const popoverPaintsAboveMenu = await helpPopup.evaluate((popup) => {
    const menu = document.querySelector('[data-slot="menu-popup"]');
    if (!(menu instanceof HTMLElement)) {
      throw new TypeError("Model picker menu popup is missing");
    }

    const menuRect = menu.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    const overlapStartX = Math.max(menuRect.left, popupRect.left);
    const overlapEndX = Math.min(menuRect.right, popupRect.right);
    const overlapStartY = Math.max(menuRect.top, popupRect.top);
    const overlapEndY = Math.min(menuRect.bottom, popupRect.bottom);
    if (overlapStartX >= overlapEndX || overlapStartY >= overlapEndY) {
      throw new Error("Reasoning-effort help does not overlap the model menu");
    }

    const topElement = document.elementFromPoint(
      (overlapStartX + overlapEndX) / 2,
      (overlapStartY + overlapEndY) / 2,
    );
    return topElement !== null && popup.contains(topElement);
  });
  expect(popoverPaintsAboveMenu).toBe(true);
});

test("prompt improvement keeps a line break added while the suggestion was pending", async ({
  page,
}) => {
  const release = Promise.withResolvers<undefined>();
  const suggestion = "Identify the main risks and recommend mitigations.";
  await page.route("**/v1/chat/improve-prompt*", async (route) => {
    await release.promise;
    await respond(
      route,
      apiJson("v1/chat/improve-prompt", "post", {
        prompt: suggestion,
        ranOn: { target: "cloud" },
      }),
    );
  });

  await page.goto("/chat", { waitUntil: "commit" });
  const composer = page.getByRole("textbox", { name: /type your question/iu });
  await expect(composer).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  const prompt = "Review this agreement.";
  await composer.fill(prompt);
  const improve = page.getByRole("button", {
    name: messages.chat.improvePrompt,
    exact: true,
  });
  try {
    await improve.click();
    await expect(
      page.getByRole("button", { name: messages.chat.improvingPrompt }),
    ).toBeVisible();
    await composer.press("End");
    await composer.press("Shift+Enter");
    await expect(composer.locator("br").first()).toBeAttached();
  } finally {
    release.resolve(undefined);
  }
  await expect(
    page.getByText(messages.chat.improvePromptDraftChanged),
  ).toBeVisible();
  await expect(composer).toHaveText(prompt);
  await expect(composer.locator("br").first()).toBeAttached();

  // With the draft untouched, the same provider result must still apply.
  await improve.click();
  await expect(composer).toHaveText(suggestion);
});

test("prompt improvement menu uses task strategies", async ({ page }) => {
  await page.goto("/chat", { waitUntil: "commit" });

  const composer = page.getByRole("textbox", {
    name: /type your question/iu,
  });
  await expect(composer).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await composer.fill("Review this agreement and identify the material risks.");

  await page
    .getByRole("button", { name: "Prompt improvement options" })
    .click();
  await expect(
    page.getByRole("menuitem", { name: /Structure the request/iu }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: /Specify the output/iu }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: /Break into steps/iu }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: /Add verification criteria/iu }),
  ).toBeVisible();
  await expect(page.getByText("Use a more formal tone")).toHaveCount(0);
});

test(
  "/new saves the trailing text once in a separate thread",
  { tag: CORE_WORKFLOW.newThread },
  async ({ page }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const transcript = page.getByRole("log");
    const finished = transcript.getByRole("button", {
      name: messages.common.regenerate,
    });
    const send = page.getByRole("button", { name: "Send message" });
    const threadRoute = /\/chat\/[0-9a-f-]{36}$/u;
    await page.goto("/chat", { waitUntil: "commit" });
    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    const original = "Create the first conversation.";
    await expect(composer).toBeVisible(ready);
    await composer.fill(original);
    await send.click();
    await expect(page).toHaveURL(threadRoute, ready);
    await expect(finished).toBeVisible(ready);
    const firstThread = new URL(page.url()).pathname;

    const question = "Draft a mutual NDA for Acme.";
    await composer.fill(`/new ${question}`);
    await send.click();
    await expect(page).toHaveURL(
      ({ pathname }) => pathname !== firstThread && threadRoute.test(pathname),
      ready,
    );
    const secondThread = new URL(page.url()).pathname;
    const sent = transcript.getByText(question, { exact: true });
    await expect(sent).toBeVisible(ready);
    await expect(transcript.getByText(`/new ${question}`)).toHaveCount(0);
    await expect(finished).toBeVisible(ready);

    // Optimistic rendering can show the right text even on a failed handoff.
    await expectSavedTextTurns(page.request, secondThread, [question]);
    await expectSavedTextTurns(page.request, firstThread, [original]);
    await page.reload({ waitUntil: "commit" });
    await expect(sent).toBeVisible(ready);
    await expect(finished).toBeVisible(ready);
    expect(new URL(page.url()).pathname).toBe(secondThread);
  },
);

// The seeded e2e user (test@stella.dev) is an org owner whose org has NO
// usage_entitlements row — the dark-launch default every production org
// starts in. We deliberately do not create an entitlement here: regressions
// that only surface in that default state must fail this spec.
test("chat composer sends a message and renders the assistant reply", async ({
  page,
}) => {
  // Keep the sticky-turn canary independent of the runner's default viewport.
  // The transcript must have enough vertical overflow to cross the sticky
  // sentinel; otherwise scrollTop is clamped before the state can become stuck.
  await page.setViewportSize({ height: 420, width: 960 });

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

  const messageText =
    "Hello from the stella e2e chat spec. This deliberately long prompt wraps across several lines so the sticky user header has a different natural and compact height. "
      .repeat(4)
      .trimEnd();
  await composer.fill(messageText);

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

  const transcript = page.getByRole("log");
  // First assertion on the thread route: its lazy chunk cold-compiles
  // on a fresh dev server, so allow the same headroom as the composer.
  await expect(transcript.getByText(messageText)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  // A "Copy" action renders only under an assistant message that has
  // non-empty text (AssistantMessageActions in
  // apps/web/src/components/chat/chat-thread-messages.tsx) — neither the
  // thinking indicator nor the error bubble has one — so its presence
  // proves an actual reply painted, independent of what the registered
  // mock model streams. Generous timeout: cold Vite chunks + the
  // streamed response both land inside this wait.
  await expect(transcript.getByRole("button", { name: "Copy" })).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  // "Regenerate" appears on the latest assistant message only once the
  // stream finished, so waiting for it pins the turn as complete before
  // the negative assertions below — otherwise an error chunk arriving
  // after partial text could slip past them.
  await expect(
    transcript.getByRole("button", { name: messages.common.regenerate }),
  ).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  // Every ChatErrorMessage variant renders a "Resend" button
  // (apps/web/src/components/chat/chat-thread-messages.tsx:329-340);
  // zero of them means the turn ended without a stream error.
  await expect(transcript.getByRole("button", { name: "Resend" })).toHaveCount(
    0,
  );
  await expect(errorBoundary).toHaveCount(0);

  // The finished answer is followed, inside the transcript, by its suggested
  // follow-ups: a section labelled by its "Next steps" heading
  // (apps/web/src/features/chat/components/suggested-followups.tsx).
  const followups = transcript.getByRole("region", {
    name: /^next steps$/iu,
  });
  await expect(followups).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(followups.getByRole("button").first()).toBeVisible();

  // Suggestions are never ghost text in the composer: a populated thread's
  // composer keeps the same accessible name as the blank-thread one above.
  const compactComposer = page.getByRole("textbox", {
    name: /type your question/iu,
  });
  await expect(compactComposer).toHaveCount(1);

  // A populated thread uses the compact composer. Its controls share the
  // editor row; regressing to a second action row creates a large empty band
  // under one-line prompts.
  const compactComposerHeight = await compactComposer.evaluate((textbox) => {
    const editor = textbox.closest(".chat-editor");
    const surface = editor?.parentElement?.parentElement;
    if (!(surface instanceof HTMLElement)) {
      throw new TypeError("Compact composer is missing its surface");
    }
    return surface.getBoundingClientRect().height;
  });
  expect(compactComposerHeight).toBeLessThanOrEqual(48);

  // The follow-ups sit after the answer's actions, not over the answer, and
  // a long suggestion wraps like text instead of scrolling sideways.
  const copyBox = await transcript
    .getByRole("button", { name: "Copy" })
    .boundingBox();
  const followupRow = followups.getByRole("button").first();
  const followupBox = await followupRow.boundingBox();
  if (copyBox === null || followupBox === null) {
    throw new Error("The answer's actions or its follow-ups have no layout");
  }
  expect(followupBox.y).toBeGreaterThanOrEqual(copyBox.y + copyBox.height);
  await expect(followupRow).toHaveCSS("white-space", "normal");

  // Pin the long user prompt at its sticky boundary. Compaction must remain
  // visual only: changing the turn's in-flow height makes Chrome scroll
  // anchoring move the sentinel back across that boundary, causing the
  // header to expand/collapse and React to commit indefinitely.
  const stickyHeader = transcript.locator("[data-stuck]").filter({
    hasText: messageText,
  });
  await expect(stickyHeader).toHaveCount(1);
  await stickyHeader.evaluate((header) => {
    const viewport = header.closest('[data-slot="scroll-area-viewport"]');
    if (viewport) {
      viewport.scrollTop = 0;
    }
  });
  const expand = stickyHeader.getByRole("button", {
    name: messages.common.showMore,
  });
  await expand.press("Enter");
  await expect(
    stickyHeader.getByRole("button", { name: messages.common.showLess }),
  ).toHaveAttribute("aria-expanded", "true");
  const availableScroll = await stickyHeader.evaluate((header) => {
    const viewport = header.closest('[data-slot="scroll-area-viewport"]');
    if (!(viewport instanceof HTMLElement)) {
      throw new TypeError("Sticky chat header is missing its scroll viewport");
    }
    return viewport.scrollHeight - viewport.clientHeight;
  });
  expect(availableScroll).toBeGreaterThan(0);
  await stickyHeader.evaluate((header) => {
    const viewport = header.closest('[data-slot="scroll-area-viewport"]');
    const turn = header.closest("[data-chat-turn-id]");
    if (!(viewport instanceof HTMLElement) || !(turn instanceof HTMLElement)) {
      throw new TypeError("Sticky chat turn is missing its scroll boundary");
    }
    // The point where the header pins, below its natural top.
    const sentinel = turn.querySelector<HTMLElement>(
      "[data-sticky-user-header-pin]",
    );
    if (!sentinel) {
      throw new Error("Sticky chat turn is missing its sentinel");
    }
    viewport.scrollTop +=
      sentinel.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top +
      sentinel.getBoundingClientRect().height +
      1;
  });
  await expect(stickyHeader).toHaveAttribute("data-stuck", "true");

  const geometrySamples = await stickyHeader.evaluate(
    async (
      header,
    ): Promise<
      { headerHeight: number; scrollHeight: number; scrollTop: number }[]
    > => {
      const viewport = header.closest('[data-slot="scroll-area-viewport"]');
      if (!(viewport instanceof HTMLElement)) {
        throw new TypeError(
          "Sticky chat header is missing its scroll viewport",
        );
      }
      const samples: {
        headerHeight: number;
        scrollHeight: number;
        scrollTop: number;
      }[] = [];
      await new Promise<void>((resolve) => {
        let framesRemaining = 120;
        const sampleFrame = () => {
          samples.push({
            headerHeight: header.getBoundingClientRect().height,
            scrollHeight: viewport.scrollHeight,
            scrollTop: viewport.scrollTop,
          });
          framesRemaining -= 1;
          if (framesRemaining === 0) {
            resolve();
            return;
          }
          requestAnimationFrame(sampleFrame);
        };
        requestAnimationFrame(sampleFrame);
      });
      return samples;
    },
  );
  expect(
    new Set(geometrySamples.map(({ headerHeight }) => headerHeight)).size,
  ).toBe(1);
  expect(
    new Set(geometrySamples.map(({ scrollHeight }) => scrollHeight)).size,
  ).toBe(1);
  expect(new Set(geometrySamples.map(({ scrollTop }) => scrollTop)).size).toBe(
    1,
  );

  await expectSavedTextTurns(page.request, new URL(page.url()).pathname, [
    messageText,
  ]);
});

// The mock model answers this marker with a `create-document` tool call (see
// apps/api/src/dev/register-mock-ai.ts). That tool is client-executed, so the
// run pauses at TanStack's native interrupt boundary, the client compiles the
// draft into the inspector and posts the result back, and the continuation
// answers with text. Every hop is asserted: the paused turn must persist, the
// durable-turn claim must accept the resume, and no run error may surface.
test("a client-executed draft tool pauses the turn, opens the draft, and resumes", async ({
  page,
}) => {
  await page.goto("/chat", { waitUntil: "commit" });
  const composer = page.getByRole("textbox", { name: /type your question/iu });
  await expect(composer).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await composer.fill(`${MOCK_CHAT_PROMPT.createDocument}: a mutual NDA.`);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/u, {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  const expectDraft = async () => {
    await expect(
      page.getByRole("textbox", { name: /chat about or edit Mutual NDA/iu }),
    ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
    const firstPage = page
      .getByTestId("folio-editor")
      .locator("[data-page-number]")
      .first();
    await expect(firstPage).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(firstPage).toContainText(
      /Confidential\s*Information\s*means\s*any\s*information\s*disclosed/iu,
    );
    await expect(firstPage).not.toContainText(/@(?:doc|title|clause)\b/iu);
  };
  await expectDraft();

  // The continuation run answered with text: the transcript carries the reply
  // and no error bubble ("Resend" renders on every ChatErrorMessage variant).
  const transcript = page.getByRole("log");
  await expect(
    transcript.getByText("The draft is open in the panel"),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  await expect(
    transcript.getByRole("button", { name: messages.common.regenerate }),
  ).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(transcript.getByRole("button", { name: "Resend" })).toHaveCount(
    0,
  );

  // The paused turn and its resumption survive a reload: the draft is
  // re-settled from the persisted tool call, and the reply is still there.
  await page.reload({ waitUntil: "commit" });
  await expectDraft();
  await expect(
    transcript.getByText("The draft is open in the panel"),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  await expect(transcript.getByRole("button", { name: "Resend" })).toHaveCount(
    0,
  );
});
