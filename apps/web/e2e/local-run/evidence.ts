import type { APIRequestContext, Page } from "@playwright/test";

import type { AIRanOn } from "@stll/api-contract/ai-execution";

import { messageText, readChatHistory } from "../helpers/chat-history";
import { expect, test } from "../helpers/test";
import { type Agent, type agentLog, messagesReceived } from "./computer";
import {
  evidenceNote,
  LOCAL_RUN_EVIDENCE,
  LOCAL_RUN_EVIDENCE_ANNOTATION,
  type LocalRunEvidence,
} from "./scenarios";

const show = (agent: Agent, evidence: LocalRunEvidence) => {
  test.info().annotations.push({
    type: LOCAL_RUN_EVIDENCE_ANNOTATION,
    description: evidenceNote(agent, evidence),
  });
};

type LocalRunProof = {
  page: Page;
  agent: Agent;
  /** The agent's log, opened before the run. */
  log: ReturnType<typeof agentLog>;
  /** Words only this run handed the agent. */
  handed: string;
  /** stella's own record of where the run took place. */
  ranOn: () => Promise<AIRanOn>;
  /** The result as the API returns it, and what it must be. */
  result: { read: () => Promise<unknown>; saved: unknown };
};

/**
 * Proves a finished run on the member's computer three ways, each recorded
 * for the verdict: the agent was handed the work, stella's record names the
 * computer and the agent, and the API still returns the result once the page
 * has loaded again.
 */
export const proveLocalRun = async ({
  page,
  agent,
  log,
  handed,
  ranOn,
  result,
}: LocalRunProof) => {
  expect(
    messagesReceived(log).some((message) => message.includes(handed)),
    `${agent} was handed "${handed}"`,
  ).toBe(true);
  show(agent, LOCAL_RUN_EVIDENCE.agentRan);

  expect(await ranOn()).toEqual({ target: "desktop", harness: agent });
  show(agent, LOCAL_RUN_EVIDENCE.ranOnComputer);

  await page.reload({ waitUntil: "commit" });
  expect(await result.read()).toEqual(result.saved);
  show(agent, LOCAL_RUN_EVIDENCE.readBack);
};

/**
 * Where the newest answer of the chat at `path` ran, by what stella stored
 * with it: only a run on the computer leaves the model its agent ran on.
 */
export const chatAnswerRanOn = async (
  request: APIRequestContext,
  path: string,
): Promise<AIRanOn> => {
  const { messages, runTarget } = await readChatHistory(request, path);
  return runTarget.kind === "local" &&
    messages.at(-1)?.metadata?.localRunModel !== undefined
    ? { target: "desktop", harness: runTarget.harness }
    : { target: "cloud" };
};

/** The chat's messages as the API returns them: who wrote each, and its text. */
export const chatTexts = async (request: APIRequestContext, path: string) => {
  const { messages } = await readChatHistory(request, path);
  return messages.map(({ role, parts }) => ({
    role,
    text: messageText({ parts }),
  }));
};
