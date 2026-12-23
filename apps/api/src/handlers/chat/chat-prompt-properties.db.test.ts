import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { properties } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  buildWorkspacePromptPartsFromDb,
  type ChatPromptTarget,
  type ChatToolAvailability,
  CLOUD_PROMPT_TARGET,
} from "@/api/handlers/chat/chat-prompt";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const PROPERTIES_IN_PROMPT = 40;
const MORE_NOTE = "the matter has more";
const LOCAL_TARGET = {
  type: "local_run",
  webSearch: "unasked",
  stellaWrites: "asks",
  skillTools: [],
} as const satisfies ChatPromptTarget;

const TOOLS = {
  docxEditMode: null,
  templateAuthoring: false,
  documentReview: false,
  webResearch: false,
  folioAgentDocTools: false,
  subagents: false,
  library: false,
} as const satisfies ChatToolAvailability;

let testDb: TestDatabase;
let ids: TestIds;
const added: SafeId<"property">[] = [];

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await testDb.delete(properties).where(inArray(properties.id, added));
  await releaseRlsFixture();
});

const addPropertiesUpTo = async (total: number) => {
  const stored = await testDb
    .select({ id: properties.id })
    .from(properties)
    .where(eq(properties.workspaceId, ids.wsB1));
  const rows = Array.from({ length: total - stored.length }, (_, index) => ({
    id: createSafeId<"property">(),
    workspaceId: ids.wsB1,
    name: `Added ${String(stored.length + index)}`,
    content: { type: "file" as const, version: 1 as const },
    tool: { type: "manual-input" as const, version: 1 as const },
    status: "fresh" as const,
  }));
  added.push(...rows.map(({ id }) => id));
  await testDb.insert(properties).values(rows);
};

const matterPrompt = async (
  promptTarget: ChatPromptTarget = CLOUD_PROMPT_TARGET,
) => {
  const parts = await buildWorkspacePromptPartsFromDb({
    documentedChatReads: [],
    promptTarget,
    refRegistry: createChatRefRegistry(),
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(testDb, [ids.wsB1], ids.orgB, ids.userB1),
    ),
    toolAvailability: TOOLS,
    userContext: null,
    workspaceId: ids.wsB1,
  });
  const prompt: string = parts.unwrap().fullPrompt;
  return { prompt, listed: [...prompt.matchAll(/\(prop_\d+, /gu)].length };
};

test("the prompt says that a matter has properties beyond the ones it lists", async () => {
  await addPropertiesUpTo(PROPERTIES_IN_PROMPT);
  const whole = await matterPrompt();

  expect(whole.listed).toBe(PROPERTIES_IN_PROMPT);
  expect(whole.prompt).not.toContain(MORE_NOTE);

  await addPropertiesUpTo(PROPERTIES_IN_PROMPT + 1);
  const bounded = await matterPrompt();

  expect(bounded.listed).toBe(PROPERTIES_IN_PROMPT);
  expect(bounded.prompt).toContain(MORE_NOTE);
  expect(bounded.prompt).toContain(
    "list them all with external_list_properties.",
  );

  const local = await matterPrompt(LOCAL_TARGET);

  expect(local.prompt).toContain("list them all with list_properties.");
});
