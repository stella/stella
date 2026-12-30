import { describe, expect, test } from "bun:test";

import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
  closedLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import type { ChatCloudStart } from "@stll/api-contract/chat-local-run-state";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import {
  messagesQuery,
  prependOlderPage,
  readChatThread,
  readOlderChatMessages,
  sentEntry,
  steeringAfterPageRead,
  toChatEntry,
  withLatestPage,
} from "./chat-messages";
import type { ChatEntry } from "./chat-messages";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const sourceFor = (fetch: Fetch) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

const CREATED_AT = "2026-10-20T10:00:00.000Z";

const CODEX = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
} as const;

/** The place of a thread whose page says `place` of it. */
const placeFrom = async (place: object) => {
  const fetch: Fetch = async () =>
    Response.json({
      messages: [],
      olderCursor: null,
      ...OWN_THREAD,
      ...place,
    });
  const page = await readChatThread({
    fetch,
    matterId: undefined,
    source: sourceFor(fetch),
    threadId: "t1",
  });
  return page.unwrap().place;
};

describe("what a thread shows of a stored message", () => {
  test("joins its text parts and sums up the steps before them by their titles", () => {
    const parts = [
      { type: "thinking", content: "Check the register first." },
      {
        type: "tool-call",
        name: "discover_tools",
        arguments: "{}",
        state: "complete",
        output: { tools: [] },
      },
      {
        type: "tool-call",
        name: "execute_typescript",
        arguments: "{}",
        state: "complete",
        output: { success: true, result: [] },
      },
      { type: "tool-result", toolCallId: "c2", content: "{}" },
      {
        type: "tool-call",
        name: "load-skill",
        arguments: "{}",
        state: "error",
      },
      { type: "text", content: "First.  " },
      { type: "text", content: "Second." },
      { type: "image", source: { type: "url", value: "x" } },
    ];
    expect(
      toChatEntry({
        id: "m1",
        role: "assistant",
        createdAt: CREATED_AT,
        parts,
      }),
    ).toEqual({
      id: "m1",
      role: "assistant",
      createdAt: CREATED_AT,
      text: "First.\n\nSecond.",
      blocks: [
        {
          type: "steps",
          key: "0",
          // A skill that failed to load is not news to the reader.
          steps: [
            { type: "reasoning", text: "Check the register first." },
            { type: "tool", label: "discover_tools", status: "done" },
            { type: "tool", label: "execute_typescript", status: "done" },
          ],
          // Finding a tool's signature and a script that read nothing are
          // no lookups: the run counts its steps.
          summary: [{ phrase: "steps", count: 3 }],
        },
        { type: "text", key: "5", markdown: "First.\n\nSecond." },
      ],
      files: [
        {
          name: "",
          mimeType: "",
          unscannedContent: [],
          fileId: null,
          placeholder: null,
        },
      ],
      drafts: [],
      contextNotice: null,
      answerParts: parts,
    });
  });

  test("keeps a finished web search as a step, having no sources tray", () => {
    expect(
      toChatEntry({
        id: "m4",
        role: "assistant",
        createdAt: CREATED_AT,
        parts: [
          {
            type: "tool-call",
            name: "web_search",
            arguments: "{}",
            state: "complete",
            output: { results: [] },
          },
          { type: "text", content: "Found it." },
        ],
      })?.blocks,
    ).toEqual([
      {
        type: "steps",
        key: "0",
        steps: [{ type: "tool", label: "web_search", status: "done" }],
        summary: [{ phrase: "searchedWeb", count: 1 }],
      },
      { type: "text", key: "1", markdown: "Found it." },
    ]);
  });

  test("names the files the person attached, and shows a message of files alone", () => {
    const parts = [
      {
        type: "document",
        source: {
          type: "url",
          value: "userfile://f1",
          mimeType: "application/pdf",
        },
        metadata: { filename: "Lease.pdf" },
      },
      {
        type: "image",
        source: {
          type: "url",
          value: "userfile://f2",
          mimeType: "image/png",
        },
        metadata: { filename: "Stamp.png" },
      },
    ];
    expect(
      toChatEntry({ id: "m2", role: "user", createdAt: CREATED_AT, parts }),
    ).toEqual({
      id: "m2",
      role: "user",
      createdAt: CREATED_AT,
      text: "",
      blocks: [],
      files: [
        {
          name: "Lease.pdf",
          mimeType: "application/pdf",
          unscannedContent: [],
          fileId: null,
          placeholder: null,
        },
        {
          name: "Stamp.png",
          mimeType: "image/png",
          unscannedContent: [],
          fileId: null,
          placeholder: null,
        },
      ],
      drafts: [],
      contextNotice: null,
      // Kept as stored, so an edit sends the files back as they are.
      parts,
    });
  });

  test("says which of a sent file's content was not scanned, as stored", () => {
    const archive = (unscannedContent: unknown) => ({
      type: "document",
      source: {
        type: "url",
        value: "userfile://f3",
        mimeType: "application/vnd.etsi.asic-e+zip",
      },
      metadata: { filename: "Bundle.asice", unscannedContent },
    });
    const filesOf = (unscannedContent: unknown) =>
      toChatEntry({
        id: "m6",
        role: "user",
        createdAt: CREATED_AT,
        parts: [archive(unscannedContent)],
      })?.files;

    expect(filesOf(["unsupportedCompression", "encrypted"])).toEqual([
      {
        name: "Bundle.asice",
        mimeType: "application/vnd.etsi.asic-e+zip",
        unscannedContent: ["encrypted", "unsupportedCompression"],
        fileId: null,
        placeholder: null,
      },
    ]);
    // A reason a newer server added, or a malformed list, still shows the file.
    expect(filesOf(["aNewerReason"])?.at(0)?.unscannedContent).toEqual([]);
    expect(filesOf("encrypted")?.at(0)?.unscannedContent).toEqual([]);
  });

  test("keeps no parts on an answer, which cannot be edited", () => {
    expect(
      toChatEntry({
        id: "a2",
        role: "assistant",
        createdAt: CREATED_AT,
        parts: [{ type: "text", content: "Done." }],
      })?.parts,
    ).toBeUndefined();
  });

  test("draws a message sent from here with its files' names, not their bytes", () => {
    expect(
      sentEntry({
        createdAt: CREATED_AT,
        draft: {
          text: "Summarise this",
          files: [
            {
              name: "Lease.pdf",
              mimeType: "application/pdf",
              dataUrl: "data:application/pdf;base64,JVBERg==",
            },
          ],
        },
        messageId: "m3",
      }),
    ).toEqual({
      id: "m3",
      role: "user",
      createdAt: CREATED_AT,
      text: "Summarise this",
      blocks: [],
      files: [
        {
          name: "Lease.pdf",
          mimeType: "application/pdf",
          unscannedContent: [],
          // Its thumbnail comes with the stored message.
          fileId: null,
          placeholder: null,
        },
      ],
      drafts: [],
      contextNotice: null,
    });
  });

  test("says what an answer's context left out, and nothing of a notice it does not know", () => {
    const answer = (metadata: unknown) =>
      toChatEntry({
        id: "m5",
        role: "assistant",
        createdAt: "2026-10-20T10:00:00.000Z",
        parts: [{ type: "text", content: "Done." }],
        metadata,
      })?.contextNotice;
    expect(answer({ contextNotice: { type: "session-not-resumed" } })).toEqual({
      type: "session-not-resumed",
    });
    expect(answer({ contextNotice: { type: "history-trimmed" } })).toEqual({
      type: "history-trimmed",
    });
    expect(
      answer({ contextNotice: { type: "from-a-newer-server" } }),
    ).toBeNull();
    expect(answer(undefined)).toBeNull();
  });

  test("names the earlier version an answer went by, and never on a question", () => {
    const entry = (role: "assistant" | "user", metadata: unknown) =>
      toChatEntry({
        id: "m7",
        role,
        createdAt: "2026-10-20T10:00:00.000Z",
        parts: [{ type: "text", content: "Done." }],
        metadata,
      });
    const read = { answeredFromVersion: 2 };
    expect(entry("assistant", read)?.answeredFromVersion).toBe(2);
    expect(entry("assistant", {})).not.toHaveProperty("answeredFromVersion");
    expect(entry("user", read)).not.toHaveProperty("answeredFromVersion");
  });

  test("names the model an answer ran on only when the harness rerouted it", () => {
    const answer = (metadata: unknown) =>
      toChatEntry({
        id: "m6",
        role: "assistant",
        createdAt: "2026-10-20T10:00:00.000Z",
        parts: [{ type: "text", content: "Done." }],
        metadata,
      })?.ranOnModel;
    expect(
      answer({ localRunModel: { requested: "gpt-5.5", ran: "gpt-5.4" } }),
    ).toBe("gpt-5.4");
    expect(
      answer({ localRunModel: { requested: "gpt-5.5", ran: "gpt-5.5" } }),
    ).toBeUndefined();
    expect(answer({ localRunModel: { ran: "gpt-5.4" } })).toBeUndefined();
    expect(answer(undefined)).toBeUndefined();
  });

  test("says once per reason why steps the run asked about went on unanswered, and nothing for one answered or waiting", () => {
    const pending = {
      requestId: "00000000-0000-7000-8000-0000000000b1",
      toolCallId: "local:run-1:item_cmd",
      status: "pending",
      ask: {
        kind: "approval",
        message: "Run the formatter over the draft",
        scope: {
          type: "known",
          paths: [],
          command: null,
          fields: [],
          grants: [],
          lasting: null,
        },
        reason: null,
        toolName: "command_execution",
        toolNamedBy: "harness",
        input: { command: "format draft.txt" },
        approvalKind: null,
        decisions: ["approve", "deny"],
      },
    } as const satisfies ChatLocalRunRequest;
    const answer = (requests: readonly ChatLocalRunRequest[]) =>
      toChatEntry({
        id: "m7",
        role: "assistant",
        createdAt: "2026-10-20T10:00:00.000Z",
        parts: [{ type: "text", content: "Done." }],
        metadata: { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: requests },
      })?.unansweredRequests;
    const finished = (requestId: string) =>
      closedLocalRunRequest(
        { ...pending, requestId },
        { status: "expired", expiry: "run_finished" },
      );
    expect(
      answer([
        finished("00000000-0000-7000-8000-0000000000b2"),
        finished("00000000-0000-7000-8000-0000000000b3"),
        closedLocalRunRequest(
          { ...pending, requestId: "00000000-0000-7000-8000-0000000000b4" },
          { status: "cancelled" },
        ),
      ]),
    ).toEqual(["runFinished", "cancelled"]);
    expect(
      answer([
        pending,
        closedLocalRunRequest(
          { ...pending, requestId: "00000000-0000-7000-8000-0000000000b5" },
          { status: "resolved", decision: "approve" },
        ),
      ]),
    ).toBeUndefined();
  });

  test("leaves out system messages and messages with nothing to draw", () => {
    expect(
      toChatEntry({
        id: "s",
        role: "system",
        createdAt: CREATED_AT,
        parts: [{ type: "text", content: "instructions" }],
      }),
    ).toBeUndefined();
    expect(
      toChatEntry({
        id: "e",
        role: "user",
        createdAt: CREATED_AT,
        parts: [{ type: "thinking", content: "private reasoning" }],
      }),
    ).toBeUndefined();
  });
});

/** A thread of the reader's own that no one else reads. */
const OWN_THREAD: { access: unknown; authorship: unknown } = {
  access: { type: "owner", sharing: "private" },
  authorship: { type: "owner" },
};

describe("reading a thread", () => {
  test("reads the latest page, then the page before its cursor", async () => {
    const calls: string[] = [];
    const fetch: Fetch = async (input) => {
      calls.push(input);
      return Response.json({
        messages: [
          {
            id: input.includes("older") ? "m0" : "m1",
            role: "user",
            createdAt: CREATED_AT,
            edited: false,
            revision: 1,
            parts: [{ type: "text", content: "Hello" }],
          },
        ],
        olderCursor: input.includes("older") ? null : "cursor/1",
        // An older page says only who wrote it; the latest says the rest.
        ...(input.includes("older")
          ? { authorship: OWN_THREAD.authorship }
          : {
              ...OWN_THREAD,
              // The rest of the thread's state rides along and is ignored.
              activeTurnId: null,
              threadExists: true,
            }),
      });
    };
    const source = sourceFor(fetch);
    const latest = await readChatThread({
      fetch,
      matterId: "matter 1",
      source,
      threadId: "t 1",
    });
    expect(latest.isOk() ? latest.value.olderCursor : latest.error._tag).toBe(
      "cursor/1",
    );
    const older = await readOlderChatMessages({
      before: "cursor/1",
      fetch,
      matterId: "matter 1",
      source,
      threadId: "t 1",
    });
    expect(
      older.isOk() ? older.value.entries.map(({ id }) => id) : older.error._tag,
    ).toEqual(["m0"]);
    // Its messages arrived, so none of their sends is open any more.
    expect(older.isOk() ? older.value.shown : null).toEqual(new Set(["m0"]));
    // It says who wrote it, so the thread knows those people too.
    expect(older.isOk() ? older.value.authorship : null).toEqual({
      type: "owner",
    });
    expect(calls).toEqual([
      "https://stella.example.com/v1/chat/threads/t%201/messages?placeChoice=none&workspaceId=matter%201",
      "https://stella.example.com/v1/chat/threads/t%201/messages/older?before=cursor%2F1&workspaceId=matter%201",
    ]);
  });

  test("names who sent each message of a shared thread, and whom each answer answered", async () => {
    const owner = {
      type: "member",
      id: "user-owner",
      name: "Petra Harbrook",
      image: null,
    } as const;
    const left = { type: "former_member", id: "user-left" } as const;
    const message = (id: string, role: "user" | "assistant") => ({
      id,
      role,
      createdAt: CREATED_AT,
      parts: [{ type: "text", content: id }],
    });
    const fetch: Fetch = async () =>
      Response.json({
        messages: [
          message("q1", "user"),
          message("a1", "assistant"),
          message("q2", "user"),
          message("a2", "assistant"),
        ],
        olderCursor: null,
        activeTurnId: null,
        access: {
          type: "participant",
          role: "view",
          owner,
          via: "member",
        },
        // The page names the messages it holds; a2 is not named yet.
        authorship: {
          type: "members",
          owner,
          authors: [
            { messageId: "q1", author: owner, edit: null, rewrite: null },
            { messageId: "a1", author: owner, edit: null, rewrite: null },
            { messageId: "q2", author: left, edit: null, rewrite: null },
          ],
        },
      });
    const page = await readChatThread({
      fetch,
      matterId: undefined,
      source: sourceFor(fetch),
      threadId: "t1",
    });
    expect(
      page.isOk()
        ? page.value.entries.map(({ author, id }) => [id, author ?? null])
        : page.error._tag,
    ).toEqual([
      ["q1", owner],
      ["a1", owner],
      ["q2", left],
      ["a2", null],
    ]);
    expect(page.isOk() ? page.value.access : null).toEqual({
      type: "participant",
      role: "view",
      owner,
      via: "member",
    });
  });

  test("names no one in a thread no one else reads", async () => {
    const fetch: Fetch = async () =>
      Response.json({
        messages: [
          {
            id: "q1",
            role: "user",
            createdAt: CREATED_AT,
            parts: [{ type: "text", content: "Hello" }],
          },
        ],
        olderCursor: null,
        activeTurnId: null,
        ...OWN_THREAD,
      });
    const page = await readChatThread({
      fetch,
      matterId: undefined,
      source: sourceFor(fetch),
      threadId: "t1",
    });
    expect(
      page.isOk() ? page.value.entries.map(({ author }) => author) : null,
    ).toEqual([undefined]);
  });

  test("says whether the thread has sent anonymized text", async () => {
    const pageFor =
      (usedAnonymization?: boolean): Fetch =>
      async () =>
        Response.json({
          messages: [],
          olderCursor: null,
          activeTurnId: null,
          ...OWN_THREAD,
          ...(usedAnonymization === undefined ? {} : { usedAnonymization }),
        });
    const read = async (fetch: Fetch) => {
      const page = await readChatThread({
        fetch,
        matterId: undefined,
        source: sourceFor(fetch),
        threadId: "t1",
      });
      return page.isOk() ? page.value.usedAnonymization : page.error._tag;
    };
    expect(await read(pageFor(true))).toBe(true);
    expect(await read(pageFor(false))).toBe(false);
    // A server from before the field reads as a thread that never anonymized.
    expect(await read(pageFor(undefined))).toBe(false);
  });

  test("says whether the turn it waits on or runs takes a message mid-turn", async () => {
    const pageFor =
      (activeTurnSteering?: string): Fetch =>
      async () =>
        Response.json({
          messages: [],
          olderCursor: null,
          activeTurnId: "turn-1",
          ...OWN_THREAD,
          ...(activeTurnSteering === undefined ? {} : { activeTurnSteering }),
        });
    const read = async (fetch: Fetch) => {
      const page = await readChatThread({
        fetch,
        matterId: undefined,
        source: sourceFor(fetch),
        threadId: "t1",
      });
      return page.isOk() ? page.value.activeTurnSteering : page.error._tag;
    };
    expect(await read(pageFor("steerable"))).toBe("steerable");
    expect(await read(pageFor("not_steerable"))).toBe("not_steerable");
    // A server from before the field: the turn takes none, so nothing waits
    // on a guess.
    expect(await read(pageFor(undefined))).toBe("not_steerable");
  });

  test("a refused answer leaves the waiting turn steerable as the page reads it again", () => {
    // Answering opened a turn that takes nothing; the server refused it
    // before it streamed, so only the page says the wait takes a message.
    expect(
      steeringAfterPageRead({
        page: "steerable",
        shown: "not_steerable",
        streamOpen: false,
      }),
    ).toBe("steerable");
    // An open stream says it for its own turn.
    expect(
      steeringAfterPageRead({
        page: "steerable",
        shown: "not_steerable",
        streamOpen: true,
      }),
    ).toBe("not_steerable");
  });

  test("says where the next message runs, and whether the thread stores it", async () => {
    expect(
      await placeFrom({ runTarget: CODEX, runTargetSource: "available" }),
    ).toEqual({
      type: "read",
      runTarget: CODEX,
      source: "available",
    });
    // A place this build cannot read is not shown as another one.
    expect(
      await placeFrom({
        runTarget: { ...CODEX, harness: "new-agent" },
        runTargetSource: "available",
      }),
    ).toEqual({ type: "unread" });
    expect(
      await placeFrom({ runTarget: CODEX, runTargetSource: "new_source" }),
    ).toEqual({
      type: "unread",
    });
  });

  test("a server that names no source runs the message where its thread runs", async () => {
    const notTaken = { type: "read", source: "not_taken" } as const;
    expect(await placeFrom({})).toEqual({
      ...notTaken,
      runTarget: { kind: "cloud", approvals: "ask" },
    });
    expect(await placeFrom({ runTarget: CODEX })).toEqual({
      ...notTaken,
      runTarget: CODEX,
    });
    expect(
      await placeFrom({ runTarget: { ...CODEX, harness: "new-agent" } }),
    ).toEqual({ type: "unread" });
  });

  test("a new chat that passed over the computer last chosen says why", async () => {
    const cloudStart = {
      messages: [],
      olderCursor: null,
      ...OWN_THREAD,
      runTarget: { kind: "cloud", approvals: "ask" },
      runTargetSource: "available",
      lastRunOn: {
        kind: "local",
        harness: "codex",
        model: "gpt-5-codex",
        reasoningEffort: null,
      },
    };
    const passedOver = async (
      page: Record<string, unknown>,
      computers: () => Response,
    ) => {
      const asked: string[] = [];
      const fetch: Fetch = async (url) => {
        const { pathname } = new URL(url);
        asked.push(pathname);
        return pathname === "/v1/chat/local-runners"
          ? computers()
          : Response.json({ ...cloudStart, ...page });
      };
      const read = await readChatThread({
        fetch,
        matterId: undefined,
        source: sourceFor(fetch),
        threadId: "t1",
      });
      const { place } = read.unwrap();
      return {
        asked: asked.length,
        why: place.type === "read" ? await place.passedOver : undefined,
      };
    };
    const signedOut = (connected: boolean) => () =>
      Response.json({
        status: "enabled",
        maxApprovals: "full_auto",
        runners: [
          {
            desktopId: "d1",
            appVersion: "1.0.0",
            connected,
            lastSeenAt: "2026-12-01T10:00:00.000Z",
            harnesses: [
              { id: "codex", version: "1.0.0", state: "needs_login" },
            ],
            linkedFolders: [],
          },
        ],
      });
    const because = (state: "needs_login" | "offline"): ChatCloudStart => ({
      harness: "codex",
      why: {
        type: "unavailable",
        state: { type: "harness", option: { harness: "codex", state } },
      },
    });

    expect((await passedOver({}, signedOut(true))).why).toEqual(
      because("needs_login"),
    );
    expect((await passedOver({}, signedOut(false))).why).toEqual(
      because("offline"),
    );
    const down = () => new Response(null, { status: 500 });
    expect((await passedOver({}, down)).why).toEqual({
      harness: "codex",
      why: { type: "check_failed" },
    });
    // Nobody was passed over, and nothing more is asked.
    for (const page of [
      { runTargetSource: "chat" },
      { lastRunOn: { kind: "cloud" } },
      { lastRunOn: null },
    ]) {
      expect(await passedOver(page, signedOut(true))).toEqual({
        asked: 1,
        why: undefined,
      });
    }
  });

  test("a global thread is read without a matter", () => {
    expect(messagesQuery({ matterId: undefined })).toBe("?placeChoice=none");
    expect(
      messagesQuery({ allowMissingThread: true, matterId: "matter 1" }),
    ).toBe("?allowMissingThread=true&placeChoice=none&workspaceId=matter%201");
    expect(messagesQuery({ before: "c", matterId: undefined })).toBe(
      "?before=c",
    );
  });

  test("a re-read latest page drops what the server no longer holds", () => {
    const entry = (id: string): ChatEntry => ({
      id,
      role: "user",
      createdAt: CREATED_AT,
      text: id,
      blocks: [],
      files: [],
      drafts: [],
      contextNotice: null,
    });
    const ids = ({
      entries,
      standalone,
    }: ReturnType<typeof withLatestPage>) => ({
      ids: entries.map(({ id }) => id),
      standalone,
    });
    // Another device edited u2: a2 and u3 left the thread.
    expect(
      ids(
        withLatestPage(
          ["u0", "a0", "u1", "a1", "u2", "a2", "u3"].map(entry),
          ["u1", "a1", "u2", "a4"].map(entry),
        ),
      ),
    ).toEqual({ ids: ["u0", "a0", "u1", "a1", "u2", "a4"], standalone: false });
    // Nothing loaded is known to come before the page: it stands alone.
    expect(
      ids(withLatestPage(["u1", "a1", "u2"].map(entry), [entry("u9")])),
    ).toEqual({
      ids: ["u9"],
      standalone: true,
    });
    expect(ids(withLatestPage([entry("u1")], []))).toEqual({
      ids: [],
      standalone: true,
    });
  });

  test("an older page goes in front, without a message twice", () => {
    const entry = (id: string): ChatEntry => ({
      id,
      role: "user",
      createdAt: CREATED_AT,
      text: id,
      blocks: [],
      files: [],
      drafts: [],
      contextNotice: null,
    });
    expect(
      prependOlderPage(
        [entry("c"), entry("d")],
        [entry("a"), entry("b"), entry("c")],
      ).map(({ id }) => id),
    ).toEqual(["a", "b", "c", "d"]);
  });
});

describe("an answer whose turn failed", () => {
  const LOCAL = {
    kind: "local",
    harness: "codex",
    model: "gpt-5-codex",
    approvals: "ask",
    reasoningEffort: null,
  } as const;
  const ASKED = {
    id: "u1",
    role: "user",
    createdAt: CREATED_AT,
    parts: [{ type: "text", content: "Which leases end this year?" }],
  };
  const failedAnswer = (error: unknown) => ({
    id: "a1",
    role: "assistant",
    createdAt: CREATED_AT,
    parts: [],
    metadata: { turnOutcome: { type: "failed", error } },
  });
  const latestPage = async (
    messages: readonly unknown[],
    runTarget?: unknown,
  ) => {
    const fetch: Fetch = async () =>
      Response.json({
        messages,
        olderCursor: null,
        activeTurnId: null,
        ...OWN_THREAD,
        ...(runTarget === undefined ? {} : { runTarget }),
      });
    const page = await readChatThread({
      fetch,
      matterId: undefined,
      source: sourceFor(fetch),
      threadId: "t1",
    });
    return page.isOk() ? page.value : undefined;
  };

  test("draws with the reason it failed, though it has no parts, and a kind this build does not know reads as unknown", () => {
    for (const [error, failure] of [
      ["local_runner_no_computer", "local_runner_no_computer"],
      ["a_kind_from_a_newer_server", "unknown"],
      [undefined, "unknown"],
    ] as const) {
      expect(toChatEntry(failedAnswer(error))).toMatchObject({
        id: "a1",
        role: "assistant",
        blocks: [],
        failure,
      });
    }
    // A turn that did not fail still leaves out an answer with nothing to draw.
    expect(
      toChatEntry({
        ...failedAnswer("unknown"),
        metadata: { turnOutcome: { type: "completed" } },
      }),
    ).toBeUndefined();
  });

  test("the latest page offers to answer the person's message again", async () => {
    const page = await latestPage(
      [ASKED, failedAnswer("local_runner_no_computer")],
      LOCAL,
    );
    expect(page?.entries.map(({ id, failure }) => ({ id, failure }))).toEqual([
      { id: "u1", failure: undefined },
      { id: "a1", failure: "local_runner_no_computer" },
    ]);
    expect(page?.retry).toEqual({
      answerId: "a1",
      messageId: "u1",
      parts: ASKED.parts,
    });
  });

  test("no retry is offered once a later answer did not fail", async () => {
    const answered = {
      id: "a2",
      role: "assistant",
      createdAt: CREATED_AT,
      parts: [{ type: "text", content: "Two of them." }],
      metadata: { turnOutcome: { type: "completed" } },
    };
    expect((await latestPage([ASKED, answered]))?.retry).toBeNull();
    expect(
      (await latestPage([failedAnswer("unknown"), ASKED, answered]))?.retry,
    ).toBeNull();
  });
});
