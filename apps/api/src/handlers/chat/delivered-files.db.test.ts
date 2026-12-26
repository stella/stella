import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  RESOURCE_TYPE,
  resourceRef,
  toChatResourceHref,
} from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb } from "@/api/db/safe-db";
import { chatMessages, chatThreads } from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { buildChatSystemPromptParts } from "@/api/handlers/chat/chat-prompt";
import { readDeliveredFiles } from "@/api/handlers/chat/delivered-files";
import { loadWindowedThreadMessages } from "@/api/handlers/chat/history-window";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { chatFileAddress } from "@/api/lib/file-delivery/chat-file-address";
import { memberSafeDb } from "@/api/tests/helpers/application-role-db";
import { seedActiveChatCompaction } from "@/api/tests/helpers/chat-compaction-checkpoint";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { wholeUntrustedPrompt } from "@/api/tests/helpers/whole-prompt";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
const threads: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  safeDb = memberSafeDb(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceIds: [ids.wsA1],
  });
});

afterAll(async () => {
  for (const id of threads) {
    await testDb.delete(chatThreads).where(eq(chatThreads.id, id));
  }
  await releaseRlsFixture();
});

type Turn = {
  role: "assistant" | "user";
  file?: SafeId<"userFile">;
  text?: string;
};

const seedThread = async (turns: readonly Turn[]) => {
  const threadId = createSafeId<"chatThread">();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Lease",
    workspaceId: ids.wsA1,
  });
  threads.push(threadId);
  const rows = turns.map(({ file, role, text = "Done." }, index) => ({
    id: createSafeId<"chatMessage">(),
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role,
    createdAt: new Date(Date.UTC(2026, 9, 1, 8, index)),
    content: toPersistedChatMessageContentV3({
      data: [
        { type: "text", content: text },
        ...(file === undefined
          ? []
          : [
              {
                type: "document" as const,
                source: {
                  type: "url" as const,
                  value: `stella://file::${file}`,
                  mimeType: PDF_MIME_TYPE,
                },
                metadata: { filename: "lease.pdf" },
              },
            ]),
      ],
    }),
  }));
  await testDb.insert(chatMessages).values(rows);
  return { threadId, messageIds: rows.map(({ id }) => id) };
};

/** The prompt a send builds: from the messages the history window still holds. */
const promptOf = async (threadId: SafeId<"chatThread">) => {
  const window = (
    await loadWindowedThreadMessages({ safeDb, threadId })
  ).unwrap();
  const parts = (
    await buildChatSystemPromptParts({
      activeDecision: undefined,
      activeExternal: undefined,
      activeFile: undefined,
      activeSkillContext: null,
      activeStatute: undefined,
      contextMatterIds: [],
      hasReachableMatter: true,
      messages: window.map(({ content, id, role }) =>
        asTestRaw<ChatMessage>({ id, role, parts: content.data }),
      ),
      offeredToolNamesForSkills: () => new Set(),
      organizationId: ids.orgA,
      practiceJurisdictions: [],
      promptTarget: {
        type: "local_run",
        openFile: null,
        skillTools: [],
        stellaTools: new Set(["save_document"]),
        stellaWrites: "asks",
        webSearch: "asks",
      },
      refRegistry: createChatRefRegistry(),
      requestedSkillNames: new Set(),
      safeDb,
      skillBindingScope: NO_SKILL_BINDING_SCOPE,
      threadId,
      userContext: undefined,
      userId: ids.userA1,
      workspaceId: null,
    })
  ).unwrap();
  return { prompt: wholeUntrustedPrompt(parts), window };
};

test("a file of a compacted answer keeps its address in the prompt", async () => {
  const [old, recent, attached, elsewhere] = [
    createSafeId<"userFile">(),
    createSafeId<"userFile">(),
    createSafeId<"userFile">(),
    createSafeId<"userFile">(),
  ];
  await seedThread([{ role: "assistant", file: elsewhere }]);
  const { messageIds, threadId } = await seedThread([
    { role: "user", file: attached },
    { role: "assistant", file: old },
    { role: "user" },
    { role: "assistant", file: recent },
  ]);
  const [first, answer, kept] = messageIds;
  if (first === undefined || answer === undefined || kept === undefined) {
    return panic("The thread was seeded with four messages");
  }
  await seedActiveChatCompaction({
    firstKeptMessageId: kept,
    firstSummarizedMessageId: first,
    lastSummarizedMessageId: answer,
    summarizedMessageCount: 2,
    testDb,
    threadId,
  });

  const { prompt, window } = await promptOf(threadId);

  expect(window.map(({ id }) => id)).not.toContain(answer);
  expect(prompt).toContain(chatFileAddress(old));
  expect(prompt.indexOf(chatFileAddress(recent))).toBeGreaterThan(-1);
  expect(prompt.indexOf(chatFileAddress(recent))).toBeLessThan(
    prompt.indexOf(chatFileAddress(old)),
  );
  expect(prompt).not.toContain(attached);
  expect(prompt).not.toContain(elsewhere);
});

test("the newest twenty files are listed, and the prompt says that there are more", async () => {
  const files = Array.from({ length: 23 }, () => createSafeId<"userFile">());
  const { threadId } = await seedThread(
    files.map((file) => ({ role: "assistant", file })),
  );

  const { prompt } = await promptOf(threadId);

  const listed = files.filter((file) => prompt.includes(chatFileAddress(file)));
  expect(listed).toEqual(files.slice(-20));
  expect(prompt).toContain("there are more");
});

test("a withdrawn answer's file is not listed", async () => {
  const [withdrawnFile, file] = [
    createSafeId<"userFile">(),
    createSafeId<"userFile">(),
  ];
  const decisionId = createSafeId<"caseLawDecision">();
  const { threadId } = await seedThread([
    {
      role: "assistant",
      file: withdrawnFile,
      text: `See [the decision](${toChatResourceHref({
        type: RESOURCE_TYPE.CASE_LAW_DECISION,
        resource: resourceRef({
          type: RESOURCE_TYPE.CASE_LAW_DECISION,
          id: decisionId,
        }),
      })}).`,
    },
    { role: "assistant", file },
  ]);

  const listed = await readDeliveredFiles({
    caseLawDb: asTestRaw<CaseLawPublicReadDb>(async () => [{ decisionId }]),
    safeDb,
    threadId,
  });

  expect(listed.unwrap().map(({ id }) => id)).toEqual([file]);
});
