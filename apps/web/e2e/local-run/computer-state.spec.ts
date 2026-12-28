import type { APIRequestContext, Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { apiGet } from "../helpers/api";
import { readChatHistory } from "../helpers/chat-history";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  agentLog,
  answers,
  chooseRunOn,
  expectComputerState,
  expectRunOn,
  expectTurnsFinished,
  filesWritten,
  messagesReceived,
  openMessageEdit,
  openNewChat,
  relinkComputer,
  send,
  sendEdit,
  setComputerOnline,
  THREAD_URL,
  transcript,
} from "./computer";
import { localRunTags } from "./scenarios";

// Turns whose computer goes away, links again, or whose edit undoes what the
// turns since wrote.

const TEXT_ANSWER =
  "Lease one is the office lease; lease two is the warehouse.";
/** `writes_file` adds notes.md to the run's folder, then answers this. */
const WROTE_ANSWER = "Wrote notes.md.";
const WRITE_NOTES = "Write the notes";
/** What the next turn tells the agent after an undo (control.ts). */
const UNDONE_NOTE = "the member undid the file changes of an earlier reply";
const UNDO_REQUEST =
  /\/chat\/threads\/[^/]+\/messages\/[^/]+\/local-files\/undo$/u;
/** The edit form's submit-time choice to keep the changed files. */
const SEND_KEEP_FILES = "Send, keep files";
/** The edit form's submit-time choice to revert the changed files first. */
const SEND_AND_REVERT = "Send and revert files";

/** Why a turn failed while none of the member's computers was connected. */
const NO_COMPUTER = "None of your computers is connected.";
/** Why a message sent meanwhile waits in the chat (chat.queue.heldComputerAway). */
const WAITS_FOR_COMPUTER =
  "Waiting for your computer: queued messages are sent once it connects.";
/** The failed turn's button that opens stella desktop and sends again. */
const OPEN_DESKTOP = "Open stella desktop";
/** What a turn, and that button, say while stella desktop opens. */
const OPENING_DESKTOP = "Opening stella desktop…";

test.beforeEach(async ({ request }) => {
  await setComputerOnline(request, true);
});

test.afterEach(async ({ request }) => {
  await setComputerOnline(request, true);
});

/** A chat whose newest turn wrote a file on the computer; that file. */
const writeNotes = async (page: Page) => {
  const log = agentLog("codex");
  await openNewChat(page);
  await chooseRunOn(page, {
    place: "computer",
    agent: "codex",
    model: "writes_file",
  });
  await send(page, WRITE_NOTES);
  await expect(answers(page, WROTE_ANSWER)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expectTurnsFinished(page, 1);
  const written = filesWritten(log);
  expect(written).toHaveLength(1);
  const [file = ""] = written;
  expect(existsSync(file), `${file} is on the computer`).toBe(true);
  return file;
};

/**
 * Wait until the chat with the notes has its own title. The agent writes it in
 * a run after the turn has ended; until then the chat is called what was asked.
 */
const expectNotesTitled = async (request: APIRequestContext, page: Page) => {
  await expect(page).toHaveURL(THREAD_URL);
  const { pathname } = new URL(page.url());
  await expect
    .poll(
      async () => {
        const { global } = await apiGet<ApiOk<"v1/chat/threads", "get">>(
          request,
          "/chat/threads?limit=50",
        );
        return global.some(
          ({ id, title }) =>
            pathname === `/chat/${id}` && title !== WRITE_NOTES,
        );
      },
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    )
    .toBe(true);
};

/** Open the edit form of the member's message that asked for the notes. */
const editNotesMessage = async (page: Page) => {
  const undoRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      UNDO_REQUEST.test(response.url()) &&
      response.ok(),
    { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
  );
  const form = await openMessageEdit(page, WRITE_NOTES);
  await undoRead;
  return form;
};

test(
  "submitting an edit of the message that wrote files prompts to revert them, focusing Send, keep files",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "undo-files",
      harnesses: ["codex"],
      case: "asks-first",
    }),
  },
  async ({ page }) => {
    await writeNotes(page);
    const form = await editNotesMessage(page);
    await expect(form.getByRole("checkbox")).toHaveCount(0);

    await sendEdit(form, "What is in the folder now?");

    const keepFiles = form.getByRole("button", { name: SEND_KEEP_FILES });
    await expect(keepFiles).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(keepFiles).toBeFocused();
    await expect(
      form.getByRole("button", { name: SEND_AND_REVERT }),
    ).toBeEnabled();
    await expect(form).toContainText(
      "1 file in the folder changed since this message. Revert it?",
    );
    await expect(form).toContainText(
      "This also undoes changes you made in the folder yourself.",
    );
  },
);

test(
  "an edit that undoes the files removes what the turns since wrote, and the edited turn is told",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "undo-files",
      harnesses: ["codex"],
      case: "undone",
    }),
  },
  async ({ page }) => {
    const file = await writeNotes(page);
    // From the chat as loaded.
    await page.reload({ waitUntil: "commit" });
    await expectTurnsFinished(page, 1);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "text",
    });

    const log = agentLog("codex");
    const form = await editNotesMessage(page);
    await sendEdit(form, "What is in the folder now?");
    const revertAndSend = form.getByRole("button", { name: SEND_AND_REVERT });
    await expect(revertAndSend).toBeEnabled({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    const undoRequest = page.waitForRequest(
      (sent) => sent.method() === "POST" && UNDO_REQUEST.test(sent.url()),
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );
    await revertAndSend.click();
    await undoRequest;

    await expect(answers(page, TEXT_ANSWER)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(form).toHaveCount(0);
    expect(existsSync(file)).toBe(false);
    // The edited turn carries the note, so the agent reads files again.
    expect(
      messagesReceived(log).some((message) => message.includes(UNDONE_NOTE)),
    ).toBe(true);
    await expect(transcript(page)).not.toContainText(WROTE_ANSWER);
  },
);

test(
  "an undo refused while the computer is offline sends nothing and keeps the file",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "undo-files",
      harnesses: ["codex"],
      case: "refused-while-offline",
    }),
  },
  async ({ page, request, browserErrors }) => {
    // The browser logs the refused undo.
    browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
    const file = await writeNotes(page);
    const before = await readFile(file);
    expect(before.byteLength).toBeGreaterThan(0);
    await expectNotesTitled(request, page);
    const deliveries = agentLog("codex");
    const thread = new URL(page.url()).pathname;
    const history = async () => {
      const { messages } = await readChatHistory(request, thread);
      return messages.map(({ id, role, parts }) => ({ id, role, parts }));
    };
    const original = await history();
    expect(original.map(({ role }) => role)).toEqual(["user", "assistant"]);
    const replacement = "What is in the folder now?";
    const sends: string[] = [];
    page.on("request", (sent) => {
      if (
        sent.method() === "POST" &&
        new URL(sent.url()).pathname === "/v1/chat"
      ) {
        sends.push(sent.url());
      }
    });
    const checkOriginal = async () => {
      expect(new URL(page.url()).pathname).toBe(thread);
      expect(await history()).toEqual(original);
      expect(await readFile(file)).toEqual(before);
      expect(sends).toEqual([]);
    };
    await page.reload({ waitUntil: "commit" });
    await expectTurnsFinished(page, 1);
    const form = await editNotesMessage(page);
    await sendEdit(form, replacement);
    const revertAndSend = form.getByRole("button", { name: SEND_AND_REVERT });
    await expect(revertAndSend).toBeEnabled({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await setComputerOnline(request, false);

    await revertAndSend.click();

    await expect(form).toContainText(
      "Your computer is offline. Open the stella desktop app and try again.",
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );
    // The draft stays, the confirmation stays open, and the turn is not replaced.
    await expect(
      form.getByRole("textbox", { name: "Edited message" }),
    ).toHaveText(replacement);
    await expect(
      form.getByRole("button", { name: SEND_KEEP_FILES }),
    ).toBeEnabled();
    await expect(answers(page, WROTE_ANSWER)).toBeVisible();
    await checkOriginal();
    // The reloaded page may ask the agent for this chat's follow-ups, never
    // with the refused edit.
    const editReceived = () =>
      messagesReceived(deliveries).some((entry) => entry.includes(replacement));
    expect(editReceived()).toBe(false);
    await setComputerOnline(request, true);
    // Keep the refused edit open until a separate chat has completed on this runner.
    const control = await page.context().newPage();
    const prompt = "Check that the computer is back online.";
    try {
      await openNewChat(control);
      await chooseRunOn(control, {
        place: "computer",
        agent: "codex",
        model: "text",
      });
      await send(control, prompt);
      await expectTurnsFinished(control, 1);
      expect(
        messagesReceived(deliveries).some((entry) => entry.includes(prompt)),
      ).toBe(true);
      expect(editReceived()).toBe(false);
      await checkOriginal();
    } finally {
      await control.close();
    }
  },
);

/** The chat shows `text` as a message that waits for the computer. */
const expectWaiting = async (page: Page, text: string) => {
  await expect(
    transcript(page)
      .getByRole("status")
      .filter({ hasText: WAITS_FOR_COMPUTER }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  await expect(transcript(page)).toContainText(text);
  await expect(transcript(page).getByText(NO_COMPUTER)).toHaveCount(0);
};

/** The waiting message went out by itself: `count` answers, nothing waits. */
const expectSentByItself = async (page: Page, count: number) => {
  await expect(answers(page, TEXT_ANSWER)).toHaveCount(count, {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(transcript(page).getByText(WAITS_FOR_COMPUTER)).toHaveCount(0);
};

test(
  "the first send of a new chat while no computer is connected waits in the chat, also after a reload, and goes out once one is",
  {
    tag: localRunTags({
      group: "computer",
      scenario: "first-send-offline",
      harnesses: ["codex"],
    }),
  },
  async ({ page, request }) => {
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "text",
    });
    await setComputerOnline(request, false);

    await send(page, "Are you there?");

    await expectWaiting(page, "Are you there?");
    await expect(page).toHaveURL(THREAD_URL);
    await page.reload({ waitUntil: "commit" });
    await expectWaiting(page, "Are you there?");
    // The chat history lists the chat before its first message is sent.
    const { pathname } = new URL(page.url());
    const { global } = await apiGet<ApiOk<"v1/chat/threads", "get">>(
      request,
      "/chat/threads?limit=50",
    );
    expect(global.map(({ id }) => `/chat/${id}`)).toContain(pathname);

    await setComputerOnline(request, true);

    await expectSentByItself(page, 1);
    await expect(transcript(page)).toContainText("Are you there?");
  },
);

/** A chat on the computer with one answered turn. */
const answeredChat = async (page: Page) => {
  await openNewChat(page);
  await chooseRunOn(page, { place: "computer", agent: "codex", model: "text" });
  await send(page, "First question");
  await expect(answers(page, TEXT_ANSWER)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(page).toHaveURL(THREAD_URL);
  await expectTurnsFinished(page, 1);
};

test(
  "a send while no computer is connected waits in the chat, also after a reload, and goes out once one is",
  {
    tag: localRunTags({
      group: "computer",
      scenario: "send-offline",
      harnesses: ["codex"],
    }),
  },
  async ({ page, request }) => {
    await answeredChat(page);
    // The page had last read the computer as connected.
    await setComputerOnline(request, false);

    await send(page, "Second question");

    await expectWaiting(page, "Second question");
    await expect(answers(page, TEXT_ANSWER)).toHaveCount(1);
    await page.reload({ waitUntil: "commit" });
    await expectWaiting(page, "Second question");
    await expect(answers(page, TEXT_ANSWER)).toHaveCount(1);

    await setComputerOnline(request, true);

    await expectSentByItself(page, 2);
  },
);

test(
  "Open stella desktop on an edited message whose turn failed with no computer sends it again once a computer is back",
  {
    tag: localRunTags({
      group: "computer",
      scenario: "desktop-opened-after-failure",
      harnesses: ["codex"],
    }),
  },
  async ({ page, request }) => {
    await answeredChat(page);
    await setComputerOnline(request, false);
    // An edit starts its turn at once and never waits in the queue.
    const form = await openMessageEdit(page, "First question");
    await sendEdit(form, "Edited question");
    await expect(transcript(page).getByText(NO_COMPUTER)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    await transcript(page).getByRole("button", { name: OPEN_DESKTOP }).click();
    // The launch waits for a computer, and says so in the button's place.
    await expect(
      transcript(page).getByRole("button", { name: OPENING_DESKTOP }),
    ).toBeDisabled();

    await setComputerOnline(request, true);

    // Sent again without another click.
    await expect(answers(page, TEXT_ANSWER)).toHaveCount(1, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(transcript(page).getByText(NO_COMPUTER)).toHaveCount(0);
  },
);

test(
  "a send while the chat shows the computer offline waits for stella desktop, and goes out once the computer is back",
  {
    tag: localRunTags({
      group: "computer",
      scenario: "send-waits-for-desktop",
      harnesses: ["codex"],
    }),
  },
  async ({ page, request }) => {
    await answeredChat(page);
    await setComputerOnline(request, false);
    // The chat as loaded reads the computer again and says it is offline.
    await page.reload({ waitUntil: "commit" });
    await expectComputerState(page, "codex", "offline");

    await send(page, "Second question");

    await expect(
      transcript(page).getByRole("status").filter({ hasText: OPENING_DESKTOP }),
    ).toBeVisible();
    await expectComputerState(page, "codex", "openingDesktop");
    await expect(answers(page, TEXT_ANSWER)).toHaveCount(1);

    await setComputerOnline(request, true);

    await expect(answers(page, TEXT_ANSWER)).toHaveCount(2, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expectRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "text",
    });
  },
);

test(
  "a computer that drops offline mid-turn picks the turn up again once it is back",
  {
    tag: localRunTags({
      group: "computer",
      scenario: "back-online-mid-turn",
      harnesses: ["codex"],
    }),
  },
  async ({ page, request }) => {
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "slow_text",
    });
    await send(page, "Answer slowly");
    await expect(answers(page, "Lease one")).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    // Back before the run's lease lapses, as after a short network drop: the
    // computer resumes the run and the turn finishes.
    await setComputerOnline(request, false);
    await setComputerOnline(request, true);
    await expect(answers(page, TEXT_ANSWER)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS * 2,
    });
  },
);

test(
  "a computer linked again ends the run its old link held, and the next turn reaches the new link",
  {
    tag: localRunTags({
      group: "computer",
      scenario: "linked-again",
      harnesses: ["codex"],
    }),
  },
  async ({ page, request }) => {
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "slow_text",
    });
    await send(page, "Answer slowly");
    await expect(answers(page, "Lease one")).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    await relinkComputer(request);

    await expect(transcript(page)).toContainText(
      "stella desktop was linked again on your computer, so this turn stopped. Send it again.",
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );

    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: "text",
    });
    await send(page, "Once more");
    await expect(answers(page, TEXT_ANSWER)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
  },
);
