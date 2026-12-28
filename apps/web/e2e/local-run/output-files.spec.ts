import type { APIRequestContext } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { messageText, readChatHistory } from "../helpers/chat-history";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  agentLog,
  answers,
  chooseRunOn,
  expectTurnsFinished,
  filesWritten,
  openNewChat,
  send,
  setComputerOnline,
  THREAD_URL,
  transcript,
} from "./computer";
import { chatAnswerRanOn, proveLocalRun } from "./evidence";
import { localRunTags } from "./scenarios";

// `writes_output` adds this file to the run's outputs folder, then answers
// (packages/agent-engine/scripts/fake-codex-app-server.ts).
const MODEL = "writes_output";
const ANSWER = "Wrote the lease summary.";
const FILE = {
  name: "lease-summary.md",
  text: "The lease ends on 31 March.\n",
} as const;

test.beforeEach(async ({ request }) => {
  await setComputerOnline(request, true);
});

const namedFile = v.object({
  type: v.literal("document"),
  metadata: v.object({ filename: v.string() }),
});

/** Who wrote each message, its text and the files it carries. */
const textsAndFiles = async (request: APIRequestContext, thread: string) =>
  (await readChatHistory(request, thread)).messages.map(({ role, parts }) => ({
    role,
    text: messageText({ parts }),
    files: parts.flatMap((part) => {
      const file = v.safeParse(namedFile, part);
      return file.success ? [file.output.metadata.filename] : [];
    }),
  }));

test(
  "a file the agent wrote for the member downloads from the chat as it was written, also after a reload",
  {
    tag: localRunTags({
      group: "chat",
      scenario: "output-files",
      harnesses: ["codex"],
    }),
  },
  async ({ page, request }) => {
    const log = agentLog("codex");
    const prompt = "Summarize the lease in a file";
    await openNewChat(page);
    await chooseRunOn(page, {
      place: "computer",
      agent: "codex",
      model: MODEL,
    });
    await send(page, prompt);
    await expect(page).toHaveURL(THREAD_URL, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(answers(page, ANSWER)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expectTurnsFinished(page, 1);
    expect(filesWritten(log).map((file) => path.basename(file))).toEqual([
      FILE.name,
    ]);

    const row = transcript(page)
      .getByRole("listitem")
      .filter({
        has: page.getByRole("link", { name: FILE.name, exact: true }),
      });
    const downloadIt = async () => {
      await expect(row).toHaveCount(1, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await row.hover();
      const [download] = await Promise.all([
        page.waitForEvent("download", {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        }),
        row.getByRole("button", { name: "Download", exact: true }).click(),
      ]);
      expect(await download.failure()).toBeNull();
      expect(download.suggestedFilename()).toBe(FILE.name);
      expect(await readFile(await download.path(), "utf-8")).toBe(FILE.text);
    };
    await downloadIt();

    const thread = new URL(page.url()).pathname;
    await proveLocalRun({
      page,
      agent: "codex",
      log,
      handed: prompt,
      ranOn: async () => await chatAnswerRanOn(request, thread),
      result: {
        read: async () => await textsAndFiles(request, thread),
        saved: [
          { role: "user", text: prompt, files: [] },
          {
            role: "assistant",
            text: expect.stringContaining(ANSWER),
            files: [FILE.name],
          },
        ],
      },
    });
    await downloadIt();
  },
);
