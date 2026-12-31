import {
  type APIResponse,
  request as playwrightRequest,
  type TestInfo,
} from "@playwright/test";
import { panic } from "better-result";
import { expect, mock, onTestFinished, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import {
  CHAT_TURN_INTENT,
  type ChatTurnIntent,
} from "@stll/api-contract/chat-turn-request";

import { accessArea } from "../core/areas/access";
import type { WorkflowArea } from "../core/areas/area";
import { CHAT_REWRITE_JOURNEY, chatArea } from "../core/areas/chat";
import { contactsArea } from "../core/areas/contacts";
import { documentsArea } from "../core/areas/documents";
import { emailArea } from "../core/areas/email";
import { legalArea } from "../core/areas/legal";
import { mattersArea } from "../core/areas/matters";
import { moneyArea } from "../core/areas/money";
import {
  chatRewriteKind,
  EVIDENCE_ANNOTATION,
  MOCK_ANNOTATION,
  observeFulfillment,
  observeRead,
  OVERLAPPING_READ_ANNOTATION,
  readDownload,
  SCREEN_ANNOTATION,
  startWorkflow,
  UNREAD_ANSWER_ANNOTATION,
} from "../core/evidence";
import { screenOf, webScreens } from "../core/screens";
import {
  CORE_WORKFLOW,
  missingEvidence,
  REQUIRED_EVIDENCE,
  requiredAnnotations,
  workflowFailures,
  type WorkflowTag,
} from "../core/workflows";
import { apiGet } from "../helpers/api";

const passing = Object.values(CORE_WORKFLOW).map((tag) => ({
  tags: [tag],
  expectedStatus: "passed",
  results: [
    {
      status: "passed",
      annotations: requiredAnnotations(tag),
    },
  ],
}));

/** The screens a journey covers, for a check that is only about its reads. */
const openedScreens = (tag: WorkflowTag) =>
  requiredAnnotations(tag).filter(({ type }) => type === SCREEN_ANNOTATION);

test("no area replaces a name, a tag or a request that another area registers", () => {
  const areas: Record<string, WorkflowArea> = {
    access: accessArea,
    chat: chatArea,
    contacts: contactsArea,
    documents: documentsArea,
    email: emailArea,
    legal: legalArea,
    matters: mattersArea,
    money: moneyArea,
  };
  expect(
    readdirSync(nodePath.join(import.meta.dir, "../core/areas")).toSorted(),
  ).toEqual(
    ["area", ...Object.keys(areas)].map((area) => `${area}.ts`).toSorted(),
  );

  const registered = Object.values(areas);
  // The type cannot refuse a stray key in an area without journeys.
  for (const { tags: own, required } of registered) {
    expect(Object.keys(required).toSorted()).toEqual(
      Object.values(own).toSorted(),
    );
  }
  // The browser may ask for what the test also reads for itself.
  const requestsOf = (kinds: { pattern: RegExp }[]) =>
    kinds.map(({ pattern }) => pattern.source.replaceAll(/\?<\w+>/gu, ""));
  const allWrites = registered.flatMap(({ writes }) => Object.values(writes));
  const allReads = registered.flatMap((area) => Object.values(area.reads));
  const allAsks = registered.flatMap((area) => Object.values(area.asks));
  const tags = registered.flatMap((area) => Object.values(area.tags));
  expect(tags.toSorted()).toEqual(Object.values(CORE_WORKFLOW).toSorted());
  for (const names of [
    registered.flatMap((area) => Object.keys(area.tags)),
    registered.flatMap(({ writes, asks, reads }) => [
      ...Object.keys(writes),
      ...Object.keys(asks),
      ...Object.keys(reads),
    ]),
    tags,
    requestsOf([...allWrites, ...allReads]),
    requestsOf([...allWrites, ...allAsks]),
  ]) {
    expect(names.length).toBeGreaterThan(0);
    expect(
      names.filter((name, index) => names.indexOf(name) !== index),
    ).toEqual([]);
  }
});

test("a filed email counts only when it came from the uploaded file", () => {
  const targets = new Map([["entityId", "one"]]);
  const query = new URLSearchParams();
  const { correspondence, "correspondence-list": list } = emailArea.reads;
  for (const [sourceEntityId, accepted] of [
    ["one", true],
    ["two", false],
    [null, false],
  ] as const) {
    const message = { sourceEntityId };
    expect(list.accepts({ value: { items: [message] }, query, targets })).toBe(
      accepted,
    );
    expect(
      correspondence.accepts({ value: { record: message }, query, targets }),
    ).toBe(accepted);
  }
  expect(list.accepts({ value: { items: [] }, query, targets })).toBe(false);
  // A matter that only gave out its address accepts a delivered message alone.
  for (const [sourceEntityId, accepted] of [
    [null, true],
    ["uploaded", false],
  ] as const) {
    const record = { sourceEntityId };
    const read = { query, targets: new Map([["workspaceId", "matter"]]) };
    expect(list.accepts({ value: { items: [record] }, ...read })).toBe(
      accepted,
    );
    expect(correspondence.accepts({ value: { record }, ...read })).toBe(
      accepted,
    );
  }
});

test("a journey names the evidence its own run did not show", () => {
  for (const { tags, results } of passing) {
    const annotations = results[0]?.annotations ?? panic("Missing annotations");
    expect(missingEvidence({ tags, annotations })).toEqual([]);
    expect(missingEvidence({ tags, annotations: [] }).at(0)).toContain(
      tags[0] ?? panic("Missing tag"),
    );
  }
  expect(missingEvidence({ tags: ["@visual"], annotations: [] })).toEqual([]);
});

test("a route file's address is the one its route declares", () => {
  const routes = nodePath.join(import.meta.dir, "../../src/routes");
  const files = readdirSync(routes, { recursive: true, encoding: "utf-8" });
  const declared = files.flatMap((file) => {
    if (screenOf(file) === undefined) {
      return [];
    }
    const id = /createFileRoute\(\s*"([^"]+)"/u
      .exec(readFileSync(nodePath.join(routes, file), "utf-8"))
      ?.at(1);
    const address = (id ?? panic(`${file} declares no route`))
      .replaceAll(/\/_[^/]+/gu, "")
      .replaceAll(/_(?=\/|$)/gu, "")
      .replace(/\/$/u, "");
    expect(screenOf(file), file).toBe(address === "" ? "/" : address);
    return [address];
  });
  expect(declared.length).toBeGreaterThan(0);
  expect(webScreens()).toContain("/time/approvals");
  expect(webScreens()).not.toContain("/dev");
});

test("a covered screen counts only when the journey opened it", async () => {
  const tag = CORE_WORKFLOW.taskName;
  const run =
    passing.find(({ tags }) => tags.includes(tag)) ?? panic("Missing journey");
  const evidence =
    run.results
      .at(0)
      ?.annotations.filter(({ type }) => type === EVIDENCE_ANNOTATION) ??
    panic("Missing evidence");
  const check = async (addresses: readonly string[]) => {
    const annotations: TestInfo["annotations"] = [];
    const workflow =
      startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
    for (const address of addresses) {
      workflow.open(address);
    }
    await workflow.stop();
    workflow.open("http://localhost/workspaces/private");
    return {
      annotations,
      failures: workflowFailures([
        ...passing.filter((other) => other !== run),
        {
          ...run,
          results: [
            { status: "passed", annotations: [...evidence, ...annotations] },
          ],
        },
      ]),
    };
  };
  const opened = [
    "about:blank",
    "http://localhost/time",
    "http://localhost/workspaces/private/view?matter=private",
    "http://localhost/workspaces/private/view",
    "http://localhost/no-such-screen/private",
  ];
  expect((await check(opened)).failures).toEqual([
    `${tag} never opened a screen it covers: /workspaces/$workspaceId`,
  ]);
  const complete = await check([
    ...opened,
    "http://localhost/workspaces/private",
  ]);
  expect(complete.failures).toEqual([]);
  expect(complete.annotations).toEqual(
    [
      "/time",
      "/workspaces/$workspaceId/$viewId",
      "/workspaces/$workspaceId",
    ].map((description) => ({ type: SCREEN_ANNOTATION, description })),
  );
});

test("each workflow needs its own first-attempt success", () => {
  expect(workflowFailures(passing)).toEqual([]);
  for (const run of passing) {
    const others = passing.filter((other) => other !== run);
    for (const replacement of [
      [],
      [run, run],
      [{ ...run, expectedStatus: "failed" }],
      [{ ...run, results: [] }],
      [{ ...run, results: [{ status: "skipped", annotations: [] }] }],
      [
        {
          ...run,
          results: [{ status: "failed", annotations: [] }, ...run.results],
        },
      ],
      [{ ...run, tags: ["@core-unknown"] }],
    ]) {
      expect(
        workflowFailures([...others, ...replacement]).length,
      ).toBeGreaterThan(0);
    }
  }
});

test("each workflow needs its own ordered evidence, even when the browser passes", () => {
  for (const run of passing) {
    const others = passing.filter((other) => other !== run);
    const annotations =
      run.results.at(0)?.annotations ?? panic("Missing evidence");
    const failures = (observed: TestInfo["annotations"]) =>
      workflowFailures([
        ...others,
        { ...run, results: [{ status: "passed", annotations: observed }] },
      ]);
    for (const index of annotations.keys()) {
      expect(failures(annotations.toSpliced(index, 1))).toHaveLength(1);
    }
    expect(failures(annotations.toReversed())).toHaveLength(1);
    expect(failures([...annotations, { type: MOCK_ANNOTATION }])).toHaveLength(
      1,
    );
  }
});

test.each([
  {
    tag: CORE_WORKFLOW.chat,
    method: "PATCH",
    write: "/chat/threads/one/title",
    read: "/chat/threads/one/title",
    unrelated: ["/chat/threads/two/title"],
    body: {},
  },
  {
    tag: CORE_WORKFLOW.template,
    method: "POST",
    write: "/templates/one/document",
    read: "/templates/one",
    unrelated: ["/templates/two"],
    body: {},
  },
  {
    tag: CORE_WORKFLOW.rename,
    method: "PATCH",
    write: "/entities/m/rename",
    read: "/entities/m/entity/one",
    unrelated: ["/entities/other/entity/one", "/entities/m/entity/two"],
    body: { entityId: "one" },
  },
  {
    tag: CORE_WORKFLOW.taskName,
    method: "PATCH",
    write: "/tasks/m",
    read: "/tasks/m/one",
    unrelated: ["/tasks/other/one", "/tasks/m/two"],
    body: { taskId: "one" },
  },
])(
  "a different target cannot satisfy the readback for %o",
  async ({ tag, method, write, read, unrelated, body }) => {
    const annotations: TestInfo["annotations"] = [];
    const workflow =
      startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
    const ok = () => true;
    const navigate = () =>
      workflow.navigation({ ok, url: () => "http://localhost/app" });
    const check = () =>
      workflowFailures(
        passing.map((run) =>
          run.tags.includes(tag)
            ? {
                ...run,
                results: [
                  {
                    status: "passed",
                    annotations: [...annotations, ...openedScreens(tag)],
                  },
                ],
              }
            : run,
        ),
      );
    const verify = async (path: string) => {
      await observeRead("GET", async () => ({
        response: { ok, url: () => `http://localhost/v1${path}/?cache=off` },
        value: undefined,
      }));
      if (tag === CORE_WORKFLOW.template) {
        await readDownload(async () => ({
          ok,
          body: async () => await Promise.resolve(Buffer.from("bytes")),
        }));
      }
      if (tag === CORE_WORKFLOW.template || tag === CORE_WORKFLOW.taskName) {
        navigate();
      }
    };
    try {
      // A setup read cannot select which resource subsequent writes belong to.
      await verify(unrelated.at(0) ?? panic("Missing unrelated path"));
      workflow.response({
        ok,
        request: () => ({
          method: () => method,
          url: () => `http://localhost/v1${write}`,
          postDataJSON: () => body,
        }),
        serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
      });
      if (tag === CORE_WORKFLOW.rename) {
        navigate();
      }
      for (const path of unrelated) {
        await verify(path);
        expect(check()).toHaveLength(1);
      }
      await verify(read);
    } finally {
      await workflow.stop();
    }
    expect(check()).toEqual([]);
  },
);

test("a second matter's write cannot finish the first matter's visibility round trip", async () => {
  const annotations: TestInfo["annotations"] = [];
  const tag = CORE_WORKFLOW.visibility;
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  const ok = () => true;
  const change = async (id: string) => {
    const url = () => `http://localhost/v1/workspaces/${id}`;
    workflow.response({
      ok,
      request: () => ({ method: () => "POST", url }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
    await observeRead("GET", async () => ({
      response: { ok, url },
      value: undefined,
    }));
  };
  try {
    await change("one");
    await change("two");
    expect(annotations.map(({ description }) => description)).toEqual([
      "update-matter",
      "matter",
    ]);
    await change("one");
    await change("one");
    workflow.navigation({ ok, url: () => "http://localhost/app" });
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    ...REQUIRED_EVIDENCE[tag],
  ]);
});

const observeConversation = (
  tag:
    | (typeof CHAT_REWRITE_JOURNEY)[ChatTurnIntent]
    | typeof CORE_WORKFLOW.newThread
    | typeof CORE_WORKFLOW.sendAfterStop
    | typeof CORE_WORKFLOW.teamSkill,
) => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  onTestFinished(async () => await workflow.stop());
  const ok = () => true;
  return {
    annotations,
    workflow,
    send: ({ threadId, id }: { threadId: string; id: string }) =>
      workflow.response({
        ok,
        request: () => ({
          method: () => "POST",
          url: () => "http://localhost/v1/chat",
          postDataJSON: () => ({
            forwardedProps: { threadId, message: { id, role: "user" } },
          }),
        }),
        serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
      }),
    rewrite: ({
      intent,
      runId,
      threadId,
    }: {
      intent: ChatTurnIntent;
      runId: string;
      threadId: string;
    }) =>
      workflow.response({
        ok,
        request: () => ({
          method: () => "POST",
          url: () => "http://localhost/v1/chat",
          postDataJSON: () => ({
            forwardedProps: {
              threadId,
              runId,
              turnIntent: intent,
              message: { id: "opening", role: "user" },
            },
          }),
        }),
        serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
      }),
    read: async (id: string) =>
      await observeRead("GET", async () => ({
        response: {
          ok,
          url: () => `http://localhost/v1/chat/threads/${id}/messages`,
        },
        value: undefined,
      })),
    reload: () =>
      workflow.navigation({ ok, url: () => "http://localhost/chat" }),
    failures: () =>
      workflowFailures(
        passing.map((run) =>
          run.tags.includes(tag)
            ? {
                ...run,
                results: [
                  {
                    status: "passed",
                    annotations: [...annotations, ...openedScreens(tag)],
                  },
                ],
              }
            : run,
        ),
      ),
  };
};

test("skill evidence requires one access for the edited skill after the turn, a matching reopen and its grants after each change", async () => {
  const { workflow, send, reload, failures } = observeConversation(
    CORE_WORKFLOW.teamSkill,
  );
  const ok = () => true;
  const read = async (path: string, value: unknown) =>
    await observeRead("GET", async () => ({
      response: { ok, url: () => `http://localhost/v1/${path}` },
      value,
    }));
  const saved = { id: "one", scope: "team", enabled: true };
  const access = {
    action: AUDIT_ACTION.ACCESS,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: "one",
  };
  const path = `audit-logs?${new URLSearchParams(access)}`;
  const page = { items: [access], nextCursor: null };
  const write = (method: "PATCH" | "POST", route: string, body?: unknown) =>
    workflow.response({
      ok,
      request: () => ({
        method: () => method,
        url: () => `http://localhost/v1/skills/${route}`,
        postDataJSON: () => body,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  write("PATCH", "one");
  write("PATCH", "one");
  write("POST", "other/publish");
  write("POST", "one/publish");
  await read("skills/one", saved);
  reload();
  await read(path, page);
  send({ threadId: "first", id: "question" });
  await read(path, { ...page, items: [] });
  await read(path, { ...page, items: [{ ...access, resourceId: "other" }] });
  await read(path, { ...page, items: [access, access] });
  await read(path, { ...page, nextCursor: "more" });
  await read(`${path}&limit=1`, page);
  await read("skills/one", saved);
  expect(failures()).toHaveLength(1);
  await read(path, page);
  await read("skills/other", saved);
  await read("skills/one", { ...saved, id: "other" });
  await read("skills/one", { ...saved, enabled: false });
  await read("skills/one", { ...saved, scope: "personal" });
  await read("skills/one", saved);
  const grants = "skills/access/list?skillId=";
  const share = (
    skillId: string,
    tier: "view" | "edit" | null,
    granteeUserId = "colleague",
  ) =>
    write("POST", `${skillId}/share`, {
      changes: [{ granteeType: "user", granteeUserId, tier }],
    });
  share("one", "view");
  share("other", "edit");
  await read(`${grants}one`, {});
  share("one", null, "another-colleague");
  await read(`${grants}one`, {});
  expect(failures()).toHaveLength(1);
  share("one", "edit");
  await read(`${grants}one`, {});
  // Every skill at once is not this skill.
  write("POST", "access/remove", { skillId: null });
  await read(`${grants}one`, {});
  share("one", null);
  await read(`${grants}other`, {});
  await read(`${grants}one&cursor=more`, {});
  expect(failures()).toHaveLength(1);
  await read(`${grants}one`, {});
  expect(failures()).toEqual([]);
});

test("/new needs independent reads for both submitted threads, even when history polling repeats", async () => {
  const { send, read, reload, failures } = observeConversation(
    CORE_WORKFLOW.newThread,
  );
  send({ threadId: "first", id: "opening" });
  send({ threadId: "second", id: "question" });
  await read("second");
  await read("second");
  await read("unrelated");
  reload();
  expect(failures()).toHaveLength(1);
  await read("first");
  reload();
  expect(failures()).toEqual([]);
});

test("a replayed send or another thread cannot complete a stopped conversation", async () => {
  const { send, read, reload, failures } = observeConversation(
    CORE_WORKFLOW.sendAfterStop,
  );
  send({ threadId: "first", id: "opening" });
  send({ threadId: "first", id: "stopped" });
  send({ threadId: "first", id: "stopped" });
  send({ threadId: "other", id: "unrelated" });
  await read("first");
  reload();
  await read("first");
  expect(failures()).toHaveLength(1);

  send({ threadId: "first", id: "followup" });
  await read("first");
  reload();
  await read("other");
  expect(failures()).toHaveLength(1);
  await read("first");
  expect(failures()).toEqual([]);
});

test("each rewrite of stored chat history has a journey of its own that must send it", () => {
  const intents = Object.values(CHAT_TURN_INTENT);
  expect(
    new Set(intents.map((intent) => CHAT_REWRITE_JOURNEY[intent])).size,
  ).toBe(intents.length);
  for (const intent of intents) {
    const required: readonly string[] =
      REQUIRED_EVIDENCE[CHAT_REWRITE_JOURNEY[intent]];
    expect(required).toContain(chatRewriteKind(intent));
  }
});

test.each(Object.values(CHAT_TURN_INTENT))(
  "only a new %s of the journey's own conversation counts as one",
  async (intent) => {
    const { annotations, failures, read, reload, rewrite, send } =
      observeConversation(CHAT_REWRITE_JOURNEY[intent]);
    const others = Object.values(CHAT_TURN_INTENT).filter(
      (other) => other !== intent,
    );
    const required: readonly string[] =
      REQUIRED_EVIDENCE[CHAT_REWRITE_JOURNEY[intent]];
    const rewrites = required.flatMap((kind, index) =>
      kind === chatRewriteKind(intent) ? [index] : [],
    );
    let sent = 0;
    // The messages the journey sends before the rewrite that follows `run`.
    const sendAfter = (run: number) => {
      const due = required
        .slice(0, rewrites.at(run))
        .filter((kind) => kind === "send").length;
      for (; sent < due; sent += 1) {
        send({ threadId: "first", id: `question ${String(sent)}` });
      }
    };
    sendAfter(0);
    // Another conversation's, another kind and a turn of its own.
    rewrite({ intent, runId: "elsewhere", threadId: "other" });
    for (const other of others) {
      rewrite({ intent: other, runId: other, threadId: "first" });
    }
    send({ threadId: "first", id: "a new turn" });
    await read("first");
    reload();
    await read("first");
    expect(failures()).toHaveLength(1);

    const runs = rewrites.length;
    for (let run = 1; run <= runs; run += 1) {
      // The same run a second time is the same rewrite.
      for (let delivery = 0; delivery < 2; delivery += 1) {
        rewrite({ intent, runId: `run ${String(run)}`, threadId: "first" });
        await read("first");
        sendAfter(run);
      }
      reload();
      await read("first");
      expect(failures()).toHaveLength(run === runs ? 0 : 1);
      expect(
        annotations.filter(
          ({ description }) => description === chatRewriteKind(intent),
        ),
      ).toHaveLength(run);
    }
  },
);

type Observer = NonNullable<ReturnType<typeof startWorkflow>>;

const openDocument = (
  workflow: Observer,
  sessionId: string | Promise<string>,
  entityId: string,
) =>
  workflow.response({
    ok: () => true,
    request: () => ({
      method: () => "POST",
      url: () => "http://localhost/v1/entities/m/desktop-edit-sessions/open",
      postDataJSON: () => ({ entityId }),
    }),
    json: async () => ({ sessionId: await sessionId }),
    serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
  });

test("checkpoint and finish evidence must belong to one editing session", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.checkpoints], annotations }) ??
    panic("Missing observer");
  const post = (path: string) =>
    workflow.response({
      ok: () => true,
      request: () => ({
        method: () => "POST",
        url: () => `http://localhost/v1/desktop-edit-sessions/${path}`,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  try {
    post("unopened/checkpoint");
    const original = Promise.withResolvers<string>();
    openDocument(workflow, original.promise, "a");
    openDocument(workflow, "other", "b");
    post("original/checkpoint");
    post("other/checkpoint");
    post("other/finalize");
    original.resolve("original");
    const versions = async (target: string) =>
      await observeRead("GET", async () => ({
        response: {
          ok: () => true,
          url: () => `http://localhost/v1/entities/${target}/versions`,
        },
        value: undefined,
      }));
    await versions("m/entity/b");
    await versions("other/entity/a");
    expect(annotations.map(({ description }) => description)).toEqual([
      "checkpoint",
    ]);
    post("original/checkpoint");
    post("original/finalize");
    await versions("m/entity/b");
    workflow.navigation({ ok: () => true, url: () => "http://localhost/app" });
    openDocument(workflow, "original", "a");
    await versions("m/entity/a");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    "checkpoint",
    "checkpoint",
    "finalize",
    "navigation",
    "versions",
  ]);
});

test("a document stored from a kept draft counts only once that draft was fetched", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.savedDraft], annotations }) ??
    panic("Missing observer");
  const respond = (method: string, path: string, reply: unknown = {}) =>
    workflow.response({
      ok: () => true,
      request: () => ({
        method: () => method,
        url: () => `http://localhost/v1/${path}`,
      }),
      json: async () => reply,
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const store = (matter: string, entityId: string) =>
    respond("POST", `uploads/${matter}/upload/finalize`, {
      finalizedResult: { type: "entity_create", entityId },
    });
  try {
    openDocument(workflow, "edit", "deleted");
    respond("POST", "desktop-edit-sessions/edit/checkpoint");
    store("m", "too-early");
    respond("GET", "entities/m/recovery-drafts");
    store("m", "after-the-list");
    respond("GET", "entities/m/recovery-drafts/another-edit");
    respond("GET", "entities/other/recovery-drafts/edit");
    store("m", "after-another-draft");
    respond("GET", "entities/m/recovery-drafts/edit");
    store("other", "elsewhere");
    store("m", "recovered");
    store("m", "another");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    "checkpoint",
    "recover-draft",
    "upload",
  ]);
});

test("only real post-write reads and completed downloads count", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.resume], annotations }) ??
    panic("Missing observer");
  const read = async (
    method: "GET" | "POST",
    response: Pick<APIResponse, "ok" | "url">,
  ) => await observeRead(method, async () => ({ response, value: undefined }));
  const url = () => "http://localhost/v1/entities/m/entity/e/versions";
  const request = () => ({
    method: () => "POST",
    url: () => "http://localhost/v1/desktop-edit-sessions/s/finalize",
  });
  const ok = () => true;
  const serverAddr = async () =>
    await Promise.resolve({ ipAddress: "127.0.0.1", port: 3001 });
  try {
    await read("GET", { url, ok: () => false });
    await read("GET", {
      ok,
      url: () => "http://localhost/api/auth/get-session",
    });
    await read("GET", { ok, url: () => "http://localhost/v1/files/m/url/f" });
    await read("POST", { ok, url: () => "http://localhost/v1/workspaces/m/" });
    await read("GET", {
      ok,
      url: () => "http://localhost/v1/entities/m/filesystem-tree",
    });
    workflow.response({ request, serverAddr, ok: () => false });
    workflow.navigation({ url, ok: () => false });
    workflow.navigation({ ok, url: () => "about:blank" });
    await readDownload(async () => ({
      ok,
      body: async () => await Promise.resolve(Buffer.alloc(0)),
    }));
    observeFulfillment({
      method: () => "POST",
      url: () => "http://localhost/v1/chat/threads/t/title/suggest",
    });
    expect(annotations).toEqual([]);

    openDocument(workflow, "s", "e");
    workflow.response({ request, serverAddr, ok });
    await read("GET", { url, ok });
    await readDownload(async () => ({
      ok,
      body: async () => await Promise.resolve(Buffer.from("bytes")),
    }));
    workflow.navigation({ ok, url: () => "http://localhost/workspaces/m" });
    expect(annotations.map(({ description }) => description)).toEqual([
      "finalize",
      "versions",
      "download",
      "navigation",
    ]);
    const restore = (method: string) =>
      workflow.response({
        request: () => ({
          method: () => method,
          url: () =>
            "http://localhost/v1/entities/m/entity/e/versions/v/restore",
        }),
        serverAddr,
        ok,
      });
    restore("GET");
    expect(annotations.at(-1)?.description).toBe("navigation");
    restore("POST");
    expect(annotations.at(-1)?.description).toBe("restore");
    workflow.navigation({ ok, url: () => "http://localhost/workspaces" });
    expect(annotations.at(-1)?.description).toBe("matter-list");
    await read("POST", {
      ok,
      url: () => "http://localhost/v1/entities/m/filesystem-tree/",
    });
    expect(annotations.at(-1)?.description).toBe("tree");
    observeFulfillment(undefined);
    observeFulfillment(request());
    observeFulfillment({ method: () => "GET", url });
    expect(annotations.slice(-3)).toEqual([
      { type: MOCK_ANNOTATION },
      { type: MOCK_ANNOTATION },
      { type: MOCK_ANNOTATION },
    ]);
  } finally {
    await workflow.stop();
  }
  expect(
    annotations.filter(({ type }) => type === MOCK_ANNOTATION),
  ).toHaveLength(3);
  const count = annotations.length;
  await read("GET", { url, ok });
  expect(annotations).toHaveLength(count);
});

test.each([
  CORE_WORKFLOW.overviewTask,
  CORE_WORKFLOW.searchTask,
  CORE_WORKFLOW.listItem,
])(
  "task collection evidence must cover the submitted target for %s",
  async (tag) => {
    const annotations: TestInfo["annotations"] = [];
    const workflow =
      startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
    const ok = () => true;
    const write = (method: string, path: string, body: unknown) =>
      workflow.response({
        ok,
        json: async () =>
          path === "/lists/m" ? { id: "a" } : { entityId: "one" },
        request: () => ({
          method: () => method,
          url: () => `http://localhost/v1${path}`,
          postDataJSON: () => body,
        }),
        serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
      });
    const read = async (path: string, id = "one") =>
      await observeRead("GET", async () => ({
        response: { ok, url: () => `http://localhost/v1${path}` },
        value: { items: [{ id }], nextCursor: null },
      }));
    const failures = () =>
      workflowFailures(
        passing.map((run) =>
          run.tags.includes(tag)
            ? {
                ...run,
                results: [
                  {
                    status: "passed",
                    annotations: [...annotations, ...openedScreens(tag)],
                  },
                ],
              }
            : run,
        ),
      );
    try {
      const list = tag === CORE_WORKFLOW.listItem;
      if (list) {
        write("PUT", "/lists/m", { name: "Checklist" });
        write("PUT", "/tasks/m", { listId: "b" });
        workflow.navigation({ ok, url: () => "http://localhost/workspaces/m" });
        await read("/lists/m");
        await read("/lists/m/b/items");
        expect(failures()).toHaveLength(1);
      }
      write("PUT", "/tasks/m", list ? { listId: "a" } : { name: "" });
      if (tag === CORE_WORKFLOW.searchTask) {
        write("PATCH", "/tasks/m", { taskId: "two" });
        await read("/tasks/m/two");
        workflow.navigation({ ok, url: () => "http://localhost/workspaces/m" });
        await read("/tasks?assignee=any&openOnly=false&matterId=m", "two");
        expect(failures()).toHaveLength(1);
        write("PATCH", "/tasks/m", { taskId: "one" });
        await read("/tasks/m/one");
      }
      workflow.navigation({ ok, url: () => "http://localhost/workspaces/m" });
      if (list) {
        await read("/lists/m");
        await read("/lists/m/b/items");
        expect(failures()).toHaveLength(1);
        await read("/lists/m/a/items", "two");
        expect(failures()).toHaveLength(1);
        await read("/lists/m/a/items");
      } else {
        for (const query of [
          "matterId=other&assignee=any&openOnly=false",
          "matterId=m&matterId=other&assignee=any&openOnly=false",
          "assignee=any&openOnly=false",
          "matterId=m",
          "matterId=m&assignee=any&openOnly=false&cursor=next",
        ]) {
          await read(`/tasks?${query}`);
          expect(failures()).toHaveLength(1);
        }
        await read("/tasks?assignee=any&openOnly=false&matterId=m", "two");
        expect(failures()).toHaveLength(1);
        await read("/tasks?assignee=any&openOnly=false&matterId=m");
      }
    } finally {
      await workflow.stop();
    }
    expect(failures()).toEqual([]);
  },
);

test("a refused or unrelated time entry cannot count as submitted or approved", async () => {
  const tag = CORE_WORKFLOW.timeApproval;
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  const ok = () => true;
  const write = (method: string, path: string, reply: unknown) =>
    workflow.response({
      ok,
      json: async () => await Promise.resolve(reply),
      request: () => ({
        method: () => method,
        url: () => `http://localhost/v1/time-entries/${path}`,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const read = async (id: string) =>
    await observeRead("GET", async () => ({
      response: { ok, url: () => `http://localhost/v1/time-entries/m/${id}` },
      value: undefined,
    }));
  const seen = () =>
    annotations
      .filter(({ type }) => type === EVIDENCE_ANNOTATION)
      .map(({ description }) => description);
  try {
    write("PUT", "m", { id: "one" });
    await read("two");
    await read("one");
    expect(seen()).toEqual(["log-time", "time-entry"]);
    for (const [path, status] of [
      ["me/submissions", "submitted"],
      ["approve", "approved"],
    ] as const) {
      const before = seen();
      write("POST", path, { results: [{ id: "one", status: "refused" }] });
      write("POST", path, { results: [{ id: "two", status }] });
      write("POST", path, { message: "Unexpected reply" });
      await read("two");
      expect(seen()).toEqual(before);
      write("POST", path, { results: [{ id: "one", status }] });
      if (path === "approve") {
        workflow.navigation({ ok, url: () => "http://localhost/time" });
      }
      await read("one");
    }
  } finally {
    await workflow.stop();
  }
  expect(seen()).toEqual([...REQUIRED_EVIDENCE[tag]]);
});

const issueAndDelete = async (deleted: string) => {
  const tag = CORE_WORKFLOW.invoiceIssue;
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  const ok = () => true;
  const read = async (path: string) =>
    await observeRead("GET", async () => ({
      response: { ok, url: () => `http://localhost/v1/${path}` },
      value: undefined,
    }));
  try {
    workflow.response({
      ok,
      json: async () => await Promise.resolve({ id: "one" }),
      request: () => ({
        method: () => "PUT",
        url: () => "http://localhost/v1/invoices/m",
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
    for (const other of ["m/two", "other/one"]) {
      await read(`invoices/${other}`);
    }
    await read("invoices/m/one");
    workflow.navigation({ ok, url: () => "http://localhost/invoices/one" });
    await read("invoices/m/two");
    await read("invoices/m/one");
    workflow.response({
      ok,
      request: () => ({
        method: () => "DELETE",
        url: () => `http://localhost/v1/invoices/${deleted}`,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
    await read("time-entries/m/time");
    workflow.navigation({ ok, url: () => "http://localhost/invoices/two" });
  } finally {
    await workflow.stop();
  }
  return annotations.map(({ description }) => description);
};

test("another invoice cannot stand for the created one", async () => {
  const required = [...REQUIRED_EVIDENCE[CORE_WORKFLOW.invoiceIssue]];
  expect(await issueAndDelete("m/one")).toEqual(required);
  expect(await issueAndDelete("m/two")).toEqual(
    required.filter((kind) => kind !== "delete-invoice"),
  );
});

test("another invoice cannot stand for the paid one", async () => {
  const tag = CORE_WORKFLOW.invoicePayment;
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  const ok = () => true;
  const post = (path: string) =>
    workflow.response({
      ok,
      request: () => ({
        method: () => "POST",
        url: () => `http://localhost/v1/invoices/${path}`,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const read = async (path: string) =>
    await observeRead("GET", async () => ({
      response: { ok, url: () => `http://localhost/v1/invoices/${path}` },
      value: undefined,
    }));
  try {
    post("m/one/payments");
    await read("m/two");
    await read("m/one");
    post("m/two/payments/p/void");
    post("m/one/payments/p/void");
    await read("m/one");
    post("m/two/payments");
    post("m/one/payments");
    workflow.navigation({ ok, url: () => "http://localhost/invoices/one" });
    await read("other/one");
    await read("m/one");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    ...REQUIRED_EVIDENCE[tag],
  ]);
});

test("the corrected original cannot stand for its replacement", async () => {
  const tag = CORE_WORKFLOW.invoiceCorrection;
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  const ok = () => true;
  const post = (path: string, reply: unknown) =>
    workflow.response({
      ok,
      json: async () => await Promise.resolve(reply),
      request: () => ({
        method: () => "POST",
        url: () => `http://localhost/v1/invoices/m/${path}`,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const read = async (id: string) =>
    await observeRead("GET", async () => ({
      response: { ok, url: () => `http://localhost/v1/invoices/m/${id}` },
      value: undefined,
    }));
  const reload = () =>
    workflow.navigation({ ok, url: () => "http://localhost/invoices" });
  try {
    post("original/corrections", {
      creditNoteId: "credit",
      replacementInvoiceId: "replacement",
    });
    reload();
    await read("original");
    await read("replacement");
    post("credit/transition", { id: "credit" });
    post("replacement/transition", { id: "replacement" });
    reload();
    await read("credit");
    await read("replacement");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    ...REQUIRED_EVIDENCE[tag],
  ]);
});

test("another expense cannot stand for the recorded one", async () => {
  const tag = CORE_WORKFLOW.expenseToInvoice;
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  const ok = () => true;
  const write = (method: "PUT" | "PATCH", path: string, id: string) =>
    workflow.response({
      ok,
      json: async () => await Promise.resolve({ id }),
      request: () => ({
        method: () => method,
        postDataJSON: () => ({ id }),
        url: () => `http://localhost/v1/${path}`,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const read = async (path: string, ...ids: string[]) =>
    await observeRead("GET", async () => ({
      response: { ok, url: () => `http://localhost/v1/${path}` },
      value: { items: ids.map((id) => ({ id })) },
    }));
  try {
    write("PUT", "expenses/m", "one");
    await read("expenses/m", "two");
    await read("expenses/m", "one");
    write("PATCH", "expenses/m", "two");
    write("PATCH", "expenses/m", "one");
    await read("expenses/m");
    await read("expenses/m", "one", "two");
    write("PUT", "invoices/m", "invoice");
    workflow.navigation({ ok, url: () => "http://localhost/invoices" });
    await read("invoices/m/invoice");
    await read("expenses/other", "one");
    await read("expenses/m", "one");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    ...REQUIRED_EVIDENCE[tag],
  ]);
});

test("another rate card cannot stand for the changed one", async () => {
  const tag = CORE_WORKFLOW.rateApplies;
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [tag], annotations }) ?? panic("Missing observer");
  const put = (path: string, status: "saved" | "refused") =>
    workflow.response({
      ok: () => status === "saved",
      json: async () => await Promise.resolve({ id: "entry" }),
      request: () => ({
        method: () => "PUT",
        url: () => `http://localhost/v1/${path}`,
      }),
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const ok = () => true;
  const read = async (path: string) =>
    await observeRead("GET", async () => ({
      response: { ok, url: () => `http://localhost/v1/${path}` },
      value: undefined,
    }));
  try {
    put("rate-cards/one/entries", "refused");
    put("rate-cards/one/entries", "saved");
    await read("rate-cards/two/entries");
    await read("rate-cards/one/entries");
    put("time-entries/m", "saved");
    workflow.navigation({ ok, url: () => "http://localhost/timesheets" });
    await read("time-entries/m/other");
    await read("time-entries/m/entry");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    ...REQUIRED_EVIDENCE[tag],
  ]);
});

test("a successful PATCH without its target ID cannot prove a task rename", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.taskName], annotations }) ??
    panic("Missing observer");
  try {
    for (const body of [null, { taskId: "" }, { entityId: "other" }]) {
      workflow.response({
        ok: () => true,
        request: () => ({
          method: () => "PATCH",
          url: () => "http://localhost/v1/tasks/m",
          postDataJSON: () => body,
        }),
        serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
      });
    }
  } finally {
    await workflow.stop();
  }
  expect(annotations).toEqual([]);
});

test("a synthetic browser write cannot count even when the helper is bypassed", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.chat], annotations }) ??
    panic("Missing observer");
  try {
    workflow.response({
      request: () => ({
        method: () => "PATCH",
        url: () => "http://localhost/v1/chat/threads/t/title",
      }),
      ok: () => true,
      serverAddr: async () => await Promise.resolve(null),
    });
  } finally {
    await workflow.stop();
  }
  expect(annotations).toContainEqual({ type: MOCK_ANNOTATION });
});

test("upload evidence follows the finalized document through the tree, stored field and download", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.upload], annotations }) ??
    panic("Missing observer");
  const post = (path: string, reply: unknown = {}) =>
    workflow.response({
      request: () => ({
        method: () => "POST",
        url: () => `http://localhost/v1/uploads/m/${path}`,
      }),
      json: async () => reply,
      ok: () => true,
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const tree = async (matter: string, entityId: string) =>
    await observeRead("POST", async () => ({
      response: {
        ok: () => true,
        url: () => `http://localhost/v1/entities/${matter}/filesystem-tree`,
      },
      value: { items: [{ entityId }] },
    }));
  const entity = async (id: string) =>
    await observeRead("GET", async () => ({
      response: {
        ok: () => true,
        url: () => `http://localhost/v1/entities/m/entity/${id}`,
      },
      value: { fields: [{ id: "stored", content: { type: "file" } }] },
    }));
  const download = async (workspaceId: string, fieldId: string) =>
    await readDownload(
      async () => ({
        ok: () => true,
        body: async () => Buffer.from("bytes"),
      }),
      { workspaceId, fieldId },
    );
  try {
    post("entity-create/tree", {
      directories: [{}],
      files: [{ uploadId: "folder-file" }],
    });
    post("presign");
    post("empty/finalize");
    post("upload/finalize", {
      finalizedResult: { type: "entity_create", entityId: "saved" },
    });
    post("wrong/finalize", {
      finalizedResult: { type: "entity_version", entityId: "other" },
    });
    await tree("other", "saved");
    await tree("m", "other");
    await tree("m", "saved");
    await entity("other");
    await download("m", "stored");
    await entity("saved");
    await download("other", "stored");
    await download("m", "wrong");
    expect(annotations.map(({ description }) => description)).toEqual([
      "upload-folder",
      "upload",
      "tree",
      "entity",
    ]);
    await download("m", "stored");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    "upload-folder",
    "upload",
    "tree",
    "entity",
    "download",
  ]);
});

test("a folder counts once every reserved file is stored, and one document is moved, copied and deleted", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.organizeFiles], annotations }) ??
    panic("Missing observer");
  const send = (method: string, path: string, body: unknown, reply: unknown) =>
    workflow.response({
      request: () => ({
        method: () => method,
        url: () => `http://localhost/v1/${path}`,
        postDataJSON: () => body,
      }),
      json: async () => reply,
      ok: () => true,
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const finalize = (uploadId: string, type: string) =>
    send("POST", `uploads/m/${uploadId}/finalize`, undefined, {
      finalizedResult: { type, entityId: uploadId },
    });
  try {
    send("POST", "uploads/m/entity-create/tree", undefined, {
      directories: [],
      files: [{ uploadId: "a" }, { uploadId: "b" }],
    });
    finalize("a", "entity_create");
    finalize("a", "entity_create");
    send("PATCH", "entities/other/move", { entityId: "b" }, {});
    finalize("b", "entity_create");
    send("PATCH", "entities/m/move", { entityId: "b" }, {});
    send("POST", "entities/m/copy-to-workspace", { entityId: "a" }, {});
    send("POST", "entities/m/copy-to-workspace", { entityId: "b" }, {});
    send("DELETE", "entities/m", { entityIds: ["a"] }, {});
    send("DELETE", "entities/m", { entityIds: ["b", "a"] }, {});
    send("DELETE", "entities/m", { entityIds: ["b"] }, {});
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    "upload-folder",
    "store-folder",
    "move-file",
    "copy-file",
    "delete-file",
  ]);
});

const folderEvidence = async (
  act: (page: {
    reserve: (matter: string, reply: unknown) => void;
    store: (matter: string, uploadId: string) => void;
  }) => void,
) => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.organizeFiles], annotations }) ??
    panic("Missing observer");
  const post = (path: string, json: () => Promise<unknown>) =>
    workflow.response({
      request: () => ({
        method: () => "POST",
        url: () => `http://localhost/v1/uploads/${path}`,
      }),
      json,
      ok: () => true,
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  try {
    act({
      reserve: (matter, reply) =>
        post(`${matter}/entity-create/tree`, async () => await reply),
      store: (matter, uploadId) =>
        post(`${matter}/${uploadId}/finalize`, async () => ({
          finalizedResult: { type: "entity_create", entityId: uploadId },
        })),
    });
  } finally {
    await workflow.stop();
  }
  return annotations.map(({ description }) => description);
};
const reservation = (...uploadIds: string[]) => ({
  directories: [{}],
  files: uploadIds.map((uploadId) => ({ uploadId })),
});

test("an empty folder reservation is no evidence", async () => {
  expect(
    await folderEvidence(({ reserve }) => reserve("m", reservation())),
  ).toEqual([]);
});

test("one document dropped without a folder is an upload", async () => {
  const dropped = { directories: [], files: [{ uploadId: "a" }] };
  expect(
    await folderEvidence(({ reserve, store }) => {
      reserve("m", dropped);
      store("m", "a");
    }),
  ).toEqual(["upload"]);
  expect(
    await folderEvidence(({ reserve }) => reserve("m", dropped)),
    "a document that was only reserved is not stored",
  ).toEqual([]);
});

test("another matter neither completes a folder nor holds it open", async () => {
  expect(
    await folderEvidence(({ reserve, store }) => {
      reserve("m", reservation("a", "b"));
      store("m", "a");
      store("other", "b");
      reserve("other", reservation("c"));
    }),
  ).toEqual(["upload-folder"]);
  expect(
    await folderEvidence(({ reserve, store }) => {
      reserve("m", reservation("a"));
      reserve("other", reservation("c"));
      store("other", "a");
      store("m", "a");
    }),
  ).toEqual(["upload-folder", "store-folder"]);
});

test("a single upload does not complete a folder", async () => {
  expect(
    await folderEvidence(({ reserve, store }) => {
      reserve("m", reservation("a", "b"));
      store("m", "a");
      store("m", "single");
    }),
  ).toEqual(["upload-folder", "upload"]);
});

test("a folder's file is no single upload when its reservation is read late or not at all", async () => {
  const late = Promise.withResolvers<unknown>();
  const read = folderEvidence(({ reserve, store }) => {
    reserve("m", late.promise);
    store("m", "a");
  });
  late.resolve(reservation("a"));
  expect(await read).toEqual(["upload-folder", "store-folder"]);
  expect(
    await folderEvidence(({ reserve, store }) => {
      reserve("m", "unreadable");
      store("m", "a");
    }),
  ).toEqual([]);
});

test("a write whose answer the browser dropped is named beside the missing step", async () => {
  const dropped = async () =>
    await Promise.reject(new TypeError("navigated away"));
  const write = (method: string, path: string, body?: unknown) => ({
    request: () => ({
      method: () => method,
      url: () => `http://localhost/v1/${path}`,
      postDataJSON: () => body,
    }),
    json: dropped,
    ok: () => true,
    serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
  });
  const annotations: TestInfo["annotations"] = [];
  const tags = [CORE_WORKFLOW.organizeFiles];
  const workflow =
    startWorkflow({ tags, annotations }) ?? panic("Missing observer");
  try {
    workflow.response(write("POST", "uploads/m/entity-create/tree"));
    workflow.response(write("POST", "uploads/m/a/finalize"));
    workflow.response(
      write("POST", "entities/m/desktop-edit-sessions/open", {
        entityId: "one",
      }),
    );
  } finally {
    await workflow.stop();
  }
  expect(annotations).toEqual(
    ["upload-folder", "upload", "open"].map((description) => ({
      type: UNREAD_ANSWER_ANNOTATION,
      description,
    })),
  );
  const missing = REQUIRED_EVIDENCE[CORE_WORKFLOW.organizeFiles].join(", ");
  expect(missingEvidence({ tags, annotations }).at(0)).toBe(
    `${CORE_WORKFLOW.organizeFiles} missing ordered evidence: ${missing}; the browser's answer could not be read: upload-folder, upload, open`,
  );
});

test("a stored version and its name must belong to one document", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.compareVersion], annotations }) ??
    panic("Missing observer");
  const send = (method: string, path: string, reply: unknown) =>
    workflow.response({
      request: () => ({
        method: () => method,
        url: () => `http://localhost/v1/${path}`,
      }),
      json: async () => reply,
      ok: () => true,
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  try {
    send("POST", "uploads/m/one/finalize", {
      finalizedResult: { type: "entity_version", entityId: "document" },
    });
    send("PATCH", "entities/m/entity/other/versions/v/label", {});
    send("PATCH", "entities/m/entity/document/versions/v/label", {});
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    "upload-version",
    "label-version",
  ]);
});

test("review evidence distinguishes pending from rejected records and requires successful writes", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.aiReview], annotations }) ??
    panic("Missing review observer");
  const path = "http://localhost/v1/docx-suggestions/m/entity/e";
  const send = (method: string, url: string, success: boolean) =>
    workflow.response({
      ok: () => success,
      request: () => ({ method: () => method, url: () => url }),
      serverAddr: async () =>
        await Promise.resolve({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const read = async (status: string, target = path) =>
    await observeRead("GET", async () => ({
      value: undefined,
      response: {
        ok: () => true,
        url: () => `${target}?status=${status}`,
      },
    }));
  try {
    send("PUT", path, false);
    send("PATCH", path, true);
    await read("accepted");
    expect(annotations).toEqual([]);
    send("PUT", path, true);
    for (const other of [path.replace("/m/", "/other/"), `${path}-other`]) {
      await read("pending", other);
      send("PATCH", `${other}/suggestion/s/resolve`, true);
    }
    expect(annotations.map(({ description }) => description)).toEqual([
      "propose",
    ]);
    await read("pending");
    send("PATCH", `${path}/suggestion/s/resolve`, true);
    await read("rejected");
    expect(annotations.map(({ description }) => description)).toEqual([
      "propose",
      "pending-suggestions",
      "resolve-proposal",
      "rejected-suggestions",
    ]);
  } finally {
    await workflow.stop();
  }
});

test("a read that a write overtook is asked again and only the later answer counts", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.chat], annotations }) ??
    panic("Missing observer");
  onTestFinished(async () => await workflow.stop());
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const path = "/chat/threads/thread/title";
  let title = "Before";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (new URL(request.url).pathname !== `/v1${path}`) {
        return new Response(null, { status: 404 });
      }
      const snapshot = title;
      started.resolve(undefined);
      await release.promise;
      return Response.json({ title: snapshot });
    },
  });
  onTestFinished(async () => await server.stop(true));
  const api = await playwrightRequest.newContext();
  onTestFinished(async () => await api.dispose());
  const get = api.get.bind(api);
  api.get = async (url, options) =>
    await get(new URL(new URL(url).pathname, server.url).href, options);
  const read = async () => await apiGet(api, path);
  try {
    const before = read();
    await started.promise;
    title = "After";
    workflow.response({
      request: () => ({
        method: () => "PATCH",
        url: () => new URL(`/v1${path}`, server.url).href,
      }),
      ok: () => true,
      serverAddr: async () => ({
        ipAddress: "127.0.0.1",
        port: Number(server.url.port),
      }),
    });
    release.resolve(undefined);
    expect(await before).toEqual({ title: "After" });
    const failures = () =>
      workflowFailures(
        passing.map((run) =>
          run.tags.includes(CORE_WORKFLOW.chat)
            ? {
                ...run,
                results: [
                  {
                    status: "passed",
                    annotations: [
                      ...annotations,
                      ...openedScreens(CORE_WORKFLOW.chat),
                    ],
                  },
                ],
              }
            : run,
        ),
      );
    expect(
      annotations.filter(({ description }) => description === "title"),
    ).toEqual([
      { type: OVERLAPPING_READ_ANNOTATION, description: "title" },
      { type: EVIDENCE_ANNOTATION, description: "title" },
    ]);
    expect(failures()).toEqual([]);
  } finally {
    release.resolve(undefined);
  }
});

test("only a registered read is asked again, and only a few times", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.rename], annotations }) ??
    panic("Missing observer");
  onTestFinished(async () => await workflow.stop());
  const asked = async (method: "GET" | "POST", path: string) => {
    const send = mock(async () => {
      workflow.navigation({
        ok: () => true,
        url: () => "http://localhost/workspaces/m/v",
      });
      return {
        response: { ok: () => true, url: () => `http://localhost${path}` },
        value: undefined,
      };
    });
    await observeRead(method, send);
    return send.mock.calls.length;
  };
  expect(await asked("POST", "/v1/time-entries/approve")).toBe(1);
  expect(await asked("GET", "/v1/unregistered")).toBe(1);
  expect(await asked("GET", "/v1/entities/m/entity/one")).toBe(5);
  expect(
    annotations.some(
      ({ type, description }) =>
        type === EVIDENCE_ANNOTATION && description === "entity",
    ),
  ).toBe(false);
  expect(
    missingEvidence({
      tags: [CORE_WORKFLOW.rename],
      annotations: [
        ...["rename-file", "navigation"].map((description) => ({
          type: EVIDENCE_ANNOTATION,
          description,
        })),
        ...annotations,
      ],
    }).at(0),
  ).toBe(
    `${CORE_WORKFLOW.rename} missing ordered evidence: entity; each entity read overlapped a write or navigation in the browser`,
  );
});

test("a tree read after a deletion counts only without the deleted document", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.documentSearch], annotations }) ??
    panic("Missing observer");
  const respond = (
    [method, path]: [string, string],
    { sent, answer }: { sent?: unknown; answer?: unknown },
  ) =>
    workflow.response({
      request: () => ({
        method: () => method,
        url: () => `http://localhost${path}`,
        postDataJSON: () => sent,
      }),
      json: async () => answer,
      ok: () => true,
      serverAddr: async () => ({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  const tree = async (...entityIds: string[]) =>
    await observeRead("POST", async () => ({
      response: {
        ok: () => true,
        url: () => "http://localhost/v1/entities/m/filesystem-tree",
      },
      value: { items: entityIds.map((entityId) => ({ entityId })) },
    }));
  try {
    respond(["POST", "/v1/uploads/m/upload/finalize"], {
      answer: { finalizedResult: { type: "entity_create", entityId: "saved" } },
    });
    await tree();
    await tree("saved");
    respond(["DELETE", "/v1/entities/m"], { sent: { entityIds: ["saved"] } });
    await tree("saved", "other");
    await tree("other");
  } finally {
    await workflow.stop();
  }
  expect(annotations.map(({ description }) => description)).toEqual([
    "upload",
    "tree",
    "delete-file",
    "tree",
  ]);
});

test("a download begun before navigation or in an earlier workflow cannot certify a reopen", async () => {
  for (const transition of ["navigation", "new-workflow"]) {
    const annotations: TestInfo["annotations"] = [];
    const start = () =>
      startWorkflow({ tags: [CORE_WORKFLOW.close], annotations }) ??
      panic("Missing observer");
    let workflow = start();
    const release = Promise.withResolvers<Buffer>();
    try {
      const send = mock(async () => ({
        ok: () => true,
        body: async () => await release.promise,
      }));
      const download = readDownload(send);
      if (transition === "navigation") {
        workflow.navigation({
          ok: () => true,
          url: () => "http://localhost/workspaces/m",
        });
      } else {
        await workflow.stop();
        workflow = start();
      }
      release.resolve(Buffer.from("earlier"));
      expect((await download).toString()).toBe("earlier");
      // Only the download asked for again after the navigation counts.
      const asked = transition === "navigation" ? 2 : 1;
      expect(send).toHaveBeenCalledTimes(asked);
      expect(
        annotations.filter(
          ({ type, description }) =>
            type === EVIDENCE_ANNOTATION && description === "download",
        ),
      ).toHaveLength(asked - 1);
      await readDownload(async () => ({
        ok: () => true,
        body: async () => Buffer.from("fresh"),
      }));
      expect(annotations.at(-1)?.description).toBe("download");
    } finally {
      release.resolve(Buffer.alloc(0));
      await workflow.stop();
    }
  }
});
