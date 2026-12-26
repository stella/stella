import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS,
  type ChatLocalRunDocument,
} from "@stll/api-contract/chat-local-run-document-call";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestClock } from "@stll/test-kit";

import { member } from "@/api/db/auth-schema";
import {
  desktopRunnerCommands,
  desktopRunnerDocumentCalls,
  desktopRunnerRuns,
  docxSuggestions,
  entities,
  entityVersions,
  fields,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { chatRoute } from "@/api/handlers/chat/routes";
import { docxSuggestionsRoute } from "@/api/handlers/docx-suggestions/routes";
import { mcpRoute } from "@/api/handlers/mcp/routes";
import { createHttpApp } from "@/api/http/app";
import { mount } from "@/api/http/route";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { mintAgentRunToken } from "@/api/mcp/agent-run-token";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import {
  approveRunCall,
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// A run on the member's computer asks for a change to the document open beside
// its chat: the run over the MCP route with its own token, the page over the
// chat and suggestion routes with the member's session, as both do for real.
// The page stands in for the editor only: it stores what it was handed.

// timeout: real sign-ins and PGlite queries, and a run waits its whole claim time.
setDefaultTimeout(120_000);

const TOOL = "suggest_changes";
const DEFAULT_ARGS = {
  operations: [
    {
      type: "replaceInBlock",
      blockId: "1A2B3C4D",
      find: "5 days",
      replace: "10 days",
      severity: "low",
      area: "Payment",
    },
  ],
};
const STORED_OPERATION = {
  id: "op-1",
  type: "replaceInBlock",
  blockId: "1A2B3C4D",
  find: "5 days",
  replace: "10 days",
};

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

const server = serveForTest(
  createHttpApp({
    routes: mount([chatRoute, docxSuggestionsRoute, mcpRoute], { prefix: "" }),
    middleware: [errorBoundary],
  }),
);
afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

type SignedIn = {
  cookie: string;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const signIn = async (): Promise<SignedIn> => {
  const session = await createHumanSession({
    email: `anna.dvorska-${Bun.randomUUIDv7()}@example.test`,
    orgName: "Open document fixture",
    orgSlugPrefix: "open-document",
  });
  return {
    cookie: session.cookieHeader,
    organizationId: toSafeId<"organization">(session.organizationId),
    userId: session.userId,
  };
};

const addVersion = async (
  workspaceId: SafeId<"workspace">,
  entityId: SafeId<"entity">,
  propertyId: SafeId<"property">,
  versionNumber: number,
) => {
  const versionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  await testDb
    .insert(entityVersions)
    .values({ id: versionId, entityId, versionNumber, workspaceId });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  await testDb.insert(fields).values({
    id: fieldId,
    workspaceId,
    propertyId,
    entityVersionId: versionId,
    content: {
      version: 1,
      type: "file",
      id: Bun.randomUUIDv7(),
      fileName: "Lease.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 2048,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  });
  return fieldId;
};

/** A member's chat running on their computer beside a Word document. */
const openChat = async ({ bound = true }: { bound?: boolean } = {}) => {
  const owner = await signIn();
  const { organizationId, userId } = owner;
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease of the office",
    reference: workspaceId,
    status: "active",
  });
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId,
  });
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Lease",
  });
  const fileFieldId = await addVersion(workspaceId, entityId, propertyId, 1);
  const document: ChatLocalRunDocument = { workspaceId, entityId, fileFieldId };
  const desktopId = Bun.randomUUIDv7();
  await seedComputer(testDb, { desktopId, owner });
  const { runId, threadId } = await seedChatRun(testDb, {
    desktopId,
    matterId: workspaceId,
    owner,
    tokenMatterIds: [workspaceId],
  });
  if (bound) {
    await testDb
      .update(desktopRunnerRuns)
      .set({ openDocument: document })
      .where(eq(desktopRunnerRuns.runId, runId));
  }
  const { token } = await mintAgentRunToken({
    kind: "desktop_chat",
    organizationId,
    userId,
    runId,
    workspaceIds: [workspaceId],
  });
  return { document, owner, propertyId, runId, threadId, token, workspaceId };
};
type OpenChat = Awaited<ReturnType<typeof openChat>>;

const rpcSchema = v.looseObject({
  result: v.looseObject({
    isError: v.optional(v.boolean()),
    structuredContent: v.optional(v.unknown()),
    content: v.optional(v.array(v.looseObject({ text: v.string() }))),
    tools: v.optional(v.array(v.looseObject({ name: v.string() }))),
  }),
});

const rpc = async (
  { token }: Pick<OpenChat, "token">,
  method: string,
  params: Record<string, unknown>,
) => {
  const response = await server.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return v.parse(rpcSchema, JSON.parse(text)).result;
};

/** The run's own call, without a card the member allowed. */
const callUnasked = async (chat: OpenChat, args: Record<string, unknown>) => {
  const { content = [], isError = false } = await rpc(chat, "tools/call", {
    name: TOOL,
    arguments: args,
  });
  return { isError, text: content.map(({ text }) => text).join("\n") };
};

/** The run's call, once the member allowed the card showing `args`. */
const call = async (
  chat: OpenChat,
  args: Record<string, unknown> = DEFAULT_ARGS,
) => {
  await approveRunCall(testDb, {
    runId: chat.runId,
    shownArguments: args,
    toolName: TOOL,
  });
  return await callUnasked(chat, args);
};

const openCallId = async ({ runId }: OpenChat): Promise<string> =>
  await waitForExternalState({
    description: "the run's change is open for a page",
    timeoutMs: 10_000,
    read: async () =>
      (
        await testDb
          .select({ id: desktopRunnerDocumentCalls.id })
          .from(desktopRunnerDocumentCalls)
          .where(
            and(
              eq(desktopRunnerDocumentCalls.runId, runId),
              eq(desktopRunnerDocumentCalls.state, "open"),
            ),
          )
      ).at(0)?.id,
  });

const post = async (
  { cookie }: SignedIn,
  path: string,
  body: unknown,
  method = "POST",
) => {
  const init = {
    method,
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  };
  const response = await server.fetch(
    new Request(`http://localhost${path}`, init),
  );
  const text = await response.text();
  return { status: response.status, body: text };
};

type ClaimOptions = {
  claimId?: string;
  document?: ChatLocalRunDocument;
  member?: SignedIn;
  threadId?: string;
};

const claim = async (
  chat: OpenChat,
  callId: string,
  {
    claimId = Bun.randomUUIDv7(),
    document = chat.document,
    member: as = chat.owner,
    threadId = chat.threadId,
  }: ClaimOptions = {},
) => {
  const { status, body } = await post(
    as,
    `/chat/threads/${threadId}/document-calls/${callId}/claim`,
    { type: "claim", claimId, document },
  );
  const parsed: unknown = JSON.parse(body);
  return { claimId, status, body: parsed };
};

const createdSchema = v.looseObject({
  items: v.array(v.looseObject({ id: v.string() })),
});

/** The page saves the change in the review list; its ids there. */
const place = async ({
  document,
  owner,
  threadId,
  workspaceId,
}: OpenChat): Promise<string[]> => {
  const created = await post(
    owner,
    `/docx-suggestions/${workspaceId}/entity/${document.entityId}`,
    {
      originThreadId: threadId,
      suggestions: [
        {
          ref: "client-1",
          opPayload: STORED_OPERATION,
          comment: null,
          severity: "low",
          area: "Payment",
        },
      ],
    },
    "PUT",
  );
  expect(created.status, created.body).toBe(200);
  return v
    .parse(createdSchema, JSON.parse(created.body))
    .items.map(({ id }) => id);
};

type AnswerOptions = {
  callId: string;
  claimId: string;
  /** How many operations the editor queued. */
  queued?: number;
  /** The queued ones that were saved. */
  suggestionIds: string[];
};

/** The page says how its call went. */
const answer = async (
  { owner, threadId }: OpenChat,
  { callId, claimId, queued = 1, suggestionIds }: AnswerOptions,
) => {
  const answered = await post(
    owner,
    `/chat/threads/${threadId}/document-calls/${callId}/answer`,
    {
      claimId,
      result: {
        ok: true,
        result: {
          queued: Array.from({ length: queued }, (_, index) => ({
            id: `op-${String(index + 1)}`,
          })),
          skipped: [],
        },
      },
      suggestionIds,
    },
  );
  expect(answered.status, answered.body).toBe(200);
};

/** The page that claimed puts the change in the review list and answers. */
const placeAndAnswer = async (
  chat: OpenChat,
  callId: string,
  claimId: string,
) => {
  const suggestionIds = await place(chat);
  await answer(chat, { callId, claimId, suggestionIds });
  return suggestionIds;
};

/** The page took the call so long ago that it is not coming back. */
const leaveBehind = async (callId: string) => {
  const { claimedAt } =
    (
      await testDb
        .select({ claimedAt: desktopRunnerDocumentCalls.claimedAt })
        .from(desktopRunnerDocumentCalls)
        .where(eq(desktopRunnerDocumentCalls.id, callId))
    ).at(0) ?? panic("The call is stored");
  await testDb
    .update(desktopRunnerDocumentCalls)
    .set({
      claimedAt: new Date(
        (claimedAt ?? panic("The call is claimed")).getTime() -
          CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS -
          1000,
      ),
    })
    .where(eq(desktopRunnerDocumentCalls.id, callId));
};

const suggestionsOf = async ({ document }: OpenChat) =>
  await testDb
    .select({ id: docxSuggestions.id, status: docxSuggestions.status })
    .from(docxSuggestions)
    .where(eq(docxSuggestions.entityId, toSafeId<"entity">(document.entityId)));

describe("a change a run asks for in the open document", () => {
  test("reaches the page as the member was shown it, waits in the review list, and is made once until the member decided", async () => {
    const chat = await openChat();
    // The member sees the null the agent sent, so the page gets it too.
    const args = {
      operations: DEFAULT_ARGS.operations.map((operation) => ({
        ...operation,
        comment: null,
      })),
    };
    const first = call(chat, args);
    const callId = await openCallId(chat);
    const claimed = await claim(chat, callId);
    expect(claimed).toMatchObject({
      status: 200,
      body: { outcome: { type: "claimed", toolName: TOOL, input: args } },
    });
    const [suggestionId] = await placeAndAnswer(chat, callId, claimed.claimId);
    const answered = await first;
    expect(answered.isError, answered.text).toBe(false);
    expect(answered.text).toContain("waiting_for_review");

    // After a reload the list is read from the server.
    expect(await suggestionsOf(chat)).toEqual([
      { id: toSafeId<"docxSuggestion">(suggestionId ?? ""), status: "pending" },
    ]);

    // The same change again, after a lost answer, is the one already made.
    expect((await call(chat, args)).text).toBe(answered.text);
    expect(await suggestionsOf(chat)).toHaveLength(1);

    const rejected = await post(
      chat.owner,
      `/docx-suggestions/${chat.workspaceId}/entity/${chat.document.entityId}/reject-pending`,
      { suggestionIds: [suggestionId] },
      "PATCH",
    );
    expect(rejected.status, rejected.body).toBe(200);
    // Decided on, the same change is a new one.
    const second = call(chat, args);
    const secondId = await openCallId(chat);
    expect(secondId).not.toBe(callId);
    const { claimId } = await claim(chat, secondId);
    await placeAndAnswer(chat, secondId, claimId);
    expect((await second).isError).toBe(false);
    expect(
      (await suggestionsOf(chat)).map(({ status }) => status).toSorted(),
    ).toEqual(["pending", "rejected"]);
  });

  test("goes to one page, of the run's own member, thread and document", async () => {
    const chat = await openChat();
    const other = await openChat();
    const pending = call(chat);
    const callId = await openCallId(chat);
    const strangers: ClaimOptions[] = [
      { member: other.owner },
      { threadId: other.threadId },
      { document: { ...chat.document, entityId: Bun.randomUUIDv7() } },
      { document: other.document },
    ];
    for (const stranger of strangers) {
      expect((await claim(chat, callId, stranger)).status).toBe(404);
    }
    const [one, two] = await Promise.all([
      claim(chat, callId),
      claim(chat, callId),
    ]);
    const outcomes = [one, two].map(({ body }) => JSON.stringify(body));
    expect(outcomes.filter((text) => text.includes(TOOL))).toHaveLength(1);
    expect(
      outcomes.filter((text) => text.includes("not_claimed")),
    ).toHaveLength(1);
    const winner = outcomes[0]?.includes(TOOL) === true ? one : two;
    const answerPath = `/chat/threads/${chat.threadId}/document-calls/${callId}/answer`;
    const forged = { result: { ok: false, error: "x" }, suggestionIds: [] };
    expect(
      (
        await post(chat.owner, answerPath, {
          ...forged,
          claimId: Bun.randomUUIDv7(),
        })
      ).status,
    ).toBe(404);
    await placeAndAnswer(chat, callId, winner.claimId);
    expect((await pending).isError).toBe(false);
  });

  test("is not handed over once the document, the matter or the membership changed", async () => {
    const newVersion = await openChat();
    const versionCall = call(newVersion);
    const versionCallId = await openCallId(newVersion);
    await addVersion(
      newVersion.workspaceId,
      toSafeId<"entity">(newVersion.document.entityId),
      newVersion.propertyId,
      2,
    );
    expect((await claim(newVersion, versionCallId)).body).toEqual({
      outcome: { type: "not_claimed" },
    });

    const closed = await openChat();
    const closedCall = call(closed);
    const closedCallId = await openCallId(closed);
    await testDb
      .update(workspaces)
      .set({ status: "archived" })
      .where(eq(workspaces.id, closed.workspaceId));
    expect((await claim(closed, closedCallId)).status).toBe(404);

    const left = await openChat();
    const leftCall = call(left);
    const leftCallId = await openCallId(left);
    // An organization keeps an owner, so another takes over first.
    const successor = await signIn();
    await testDb.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId: left.owner.organizationId,
      userId: successor.userId,
      role: "owner",
      createdAt: new Date(createTestClock().now()),
    });
    await testDb
      .delete(member)
      .where(
        and(
          eq(member.organizationId, left.owner.organizationId),
          eq(member.userId, left.owner.userId),
        ),
      );
    expect((await claim(left, leftCallId)).status).toBeGreaterThanOrEqual(400);

    // Nobody took them, and each run hears so within the bounded wait.
    const versionResult = await versionCall;
    expect(versionResult.isError).toBe(true);
    expect(versionResult.text).toContain("another version");
    for (const result of await Promise.all([closedCall, leftCall])) {
      expect(result.isError).toBe(true);
      expect(result.text).toContain("nothing was suggested");
    }
    for (const chat of [newVersion, closed, left]) {
      expect(await suggestionsOf(chat)).toEqual([]);
    }
  });

  test("is not called suggested when nothing of it was saved, and is made anew when asked for again", async () => {
    const chat = await openChat();
    const first = call(chat);
    const callId = await openCallId(chat);
    const { claimId } = await claim(chat, callId);
    // The editor queued it, but saving failed or the document has too many.
    await answer(chat, { callId, claimId, suggestionIds: [] });
    const unsaved = await first;
    expect(unsaved.isError).toBe(true);
    expect(unsaved.text).toContain("could not save");

    const second = call(chat);
    const secondId = await openCallId(chat);
    expect(secondId).not.toBe(callId);
    const again = await claim(chat, secondId);
    await placeAndAnswer(chat, secondId, again.claimId);
    const saved = await second;
    expect(saved.isError, saved.text).toBe(false);
    expect(saved.text).toContain("waiting_for_review");
    expect(await suggestionsOf(chat)).toHaveLength(1);
  });

  test("may be saved although its page could not tell, and is then not made twice", async () => {
    const chat = await openChat();
    const first = call(chat);
    const callId = await openCallId(chat);
    const { claimId } = await claim(chat, callId);
    await place(chat);
    await answer(chat, { callId, claimId, suggestionIds: [] });
    expect((await first).text).toContain("has not confirmed it");
    expect((await call(chat)).text).toContain("has not confirmed it");
    expect(await suggestionsOf(chat)).toHaveLength(1);
  });

  test("names how many of its suggestions were saved", async () => {
    const chat = await openChat();
    const pending = call(chat);
    const callId = await openCallId(chat);
    const { claimId } = await claim(chat, callId);
    await answer(chat, {
      callId,
      claimId,
      queued: 3,
      suggestionIds: await place(chat),
    });
    const { text } = await pending;
    expect(text).toContain("partly_waiting_for_review");
    expect(text).toContain("Only 1 of 3");
  });

  test.each(["nothing", "the change"] as const)(
    "whose page left after it took the call, with %s saved, ends truthfully",
    async (saved) => {
      const chat = await openChat();
      const first = call(chat);
      const callId = await openCallId(chat);
      await claim(chat, callId);
      if (saved === "the change") {
        await place(chat);
      }
      expect((await first).text).toContain("has not confirmed it");
      await leaveBehind(callId);

      const second = call(chat);
      if (saved === "nothing") {
        const secondId = await openCallId(chat);
        const { claimId } = await claim(chat, secondId);
        await placeAndAnswer(chat, secondId, claimId);
        expect((await second).text).toContain("waiting_for_review");
      } else {
        expect((await second).text).toContain("has not confirmed it");
      }
      expect(await suggestionsOf(chat)).toHaveLength(1);
    },
  );

  test("ends as stopped once the run was told to stop", async () => {
    const chat = await openChat();
    const pending = call(chat);
    const callId = await openCallId(chat);
    await testDb.insert(desktopRunnerCommands).values({
      runId: chat.runId,
      kind: "run.interrupt",
      commandKey: Bun.randomUUIDv7(),
      payload: {},
    });
    expect((await claim(chat, callId)).body).toEqual({
      outcome: { type: "not_claimed" },
    });
    const stopped = await pending;
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain("told to stop");
    expect(stopped.text).not.toContain("not open in stella");
  });

  test("needs the member's approval of exactly these arguments", async () => {
    const chat = await openChat();
    await approveRunCall(testDb, {
      runId: chat.runId,
      shownArguments: { operations: [] },
      toolName: TOOL,
    });
    expect((await callUnasked(chat, DEFAULT_ARGS)).isError).toBe(true);
    expect(await suggestionsOf(chat)).toEqual([]);
  });

  test("is refused with an operation the run is not offered", async () => {
    const chat = await openChat();
    const { tools = [] } = await rpc(chat, "tools/list", {});
    const offered = JSON.stringify(tools.find(({ name }) => name === TOOL));
    expect(offered).toContain('"splitTableCell"');
    const [change] = DEFAULT_ARGS.operations;
    const withheld = [
      { type: "mergeTableCells", blockId: "1A2B3C4D", endBlockId: "5E6F7A8B" },
      { type: "replaceRange", range: { blockId: "1A2B3C4D" }, replace: "x" },
      { type: "commentOnRange", range: { blockId: "1A2B3C4D" }, comment: "x" },
    ];
    for (const operation of withheld) {
      expect(offered).not.toContain(`"${operation.type}"`);
      // A batch is refused whole: no page is asked for the rest of it.
      const { isError, text } = await call(chat, {
        operations: [change, { ...operation, severity: "low", area: "Table" }],
      });
      expect(isError).toBe(true);
      expect(text).toContain("operations.1.type: The allowed values are");
    }
    expect(
      await testDb
        .select({ id: desktopRunnerDocumentCalls.id })
        .from(desktopRunnerDocumentCalls)
        .where(eq(desktopRunnerDocumentCalls.runId, chat.runId)),
    ).toEqual([]);
  });

  test("is offered only to a run with an open document", async () => {
    const offered = async (chat: OpenChat) =>
      ((await rpc(chat, "tools/list", {})).tools ?? []).map(({ name }) => name);
    expect(await offered(await openChat())).toContain(TOOL);
    const unbound = await openChat({ bound: false });
    expect(await offered(unbound)).not.toContain(TOOL);
    expect((await call(unbound)).isError).toBe(true);
  });
});
