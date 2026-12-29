import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { Temporal } from "temporal-polyfill/full";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { ApiRequestError, createPutIntent } from "./api-request";
import {
  assigneesWithoutAccess,
  chosenAssignees,
  chosenDueDate,
  createTask,
  listMatterMembers,
  newTaskAssignees,
  readTask,
  setTaskAssignee,
} from "./tasks";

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
    generation: store.generation(),
    store,
  });
};

type Sent = { url: string; method: string; body: unknown };

const recording = (answer: unknown) => {
  const sent: Sent[] = [];
  const fetch: Fetch = async (input, init) => {
    sent.push({
      url: input,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Response.json(answer);
  };
  return { fetch, sent };
};

describe("task assignees", () => {
  test("a task's assignees are read with their names, and none is an empty list", async () => {
    const withPeople = recording({
      id: "task-1",
      createdAt: "2028-03-01T10:00:00.000Z",
      updatedAt: null,
      status: "open",
      assignees: [
        { userId: "user-2", user: { id: "user-2", name: "Eva Nováková" } },
        { userId: "user-3", user: null },
      ],
    });
    const read = await readTask({
      fetch: withPeople.fetch,
      matterId: "matter-1",
      source: sourceFor(withPeople.fetch),
      taskId: "task-1",
    });
    expect(read.isOk() ? read.value.assignees : null).toEqual([
      { userId: "user-2", user: { id: "user-2", name: "Eva Nováková" } },
      { userId: "user-3", user: null },
    ]);

    const without = recording({
      id: "task-1",
      createdAt: "2028-03-01T10:00:00.000Z",
      updatedAt: null,
      status: "open",
    });
    const bare = await readTask({
      fetch: without.fetch,
      matterId: "matter-1",
      source: sourceFor(without.fetch),
      taskId: "task-1",
    });
    expect(bare.isOk() ? bare.value.assignees : null).toEqual([]);
  });

  test("the matter's members come from its members route", async () => {
    const { fetch, sent } = recording([
      { userId: "user-2", user: { id: "user-2", name: "Eva Nováková" } },
    ]);
    const members = await listMatterMembers({
      fetch,
      matterId: "matter 1",
      source: sourceFor(fetch),
    });
    expect(members.isOk() ? members.value.length : 0).toBe(1);
    expect(sent.at(0)?.url).toBe(
      "https://stella.example.com/v1/workspaces/matter%201/members",
    );
  });

  test("assigning posts and unassigning deletes the same person on the task", async () => {
    const { fetch, sent } = recording({});
    const source = sourceFor(fetch);
    for (const assigned of [true, false]) {
      const result = await setTaskAssignee({
        assigned,
        fetch,
        matterId: "matter-1",
        source,
        taskId: "task-1",
        userId: "user-2",
      });
      expect(result.isOk()).toBe(true);
    }
    expect(
      sent.map(({ method, url, body }) => ({ method, url, body })),
    ).toEqual([
      {
        method: "POST",
        url: "https://stella.example.com/v1/tasks/matter-1/assignees",
        body: { taskId: "task-1", userId: "user-2" },
      },
      {
        method: "DELETE",
        url: "https://stella.example.com/v1/tasks/matter-1/assignees",
        body: { taskId: "task-1", userId: "user-2" },
      },
    ]);
  });

  test("a new task sends its assignees and due day, and leaves out what is unset", async () => {
    const chosen = recording({ entityId: "task-9" });
    const created = await createTask({
      intent: createPutIntent(() => "task-request"),
      assigneeIds: ["user-2", "user-1"],
      dueDate: "2026-11-06",
      fetch: chosen.fetch,
      matterId: "matter-1",
      name: "Draft the reply",
      source: sourceFor(chosen.fetch),
    });
    expect(created.isOk() ? created.value : null).toBe("task-9");
    expect(chosen.sent.at(-1)?.body).toEqual({
      assigneeIds: ["user-1", "user-2"],
      dueDate: "2026-11-06",
      name: "Draft the reply",
    });

    const nobody = recording({ entityId: "task-10" });
    await createTask({
      intent: createPutIntent(() => "task-request"),
      assigneeIds: [],
      dueDate: null,
      fetch: nobody.fetch,
      matterId: "matter-1",
      name: "Unassigned",
      source: sourceFor(nobody.fetch),
    });
    expect(nobody.sent.at(-1)?.body).toEqual({
      assigneeIds: [],
      name: "Unassigned",
    });

    const unset = recording({ entityId: "task-11" });
    await createTask({
      intent: createPutIntent(() => "task-request"),
      dueDate: null,
      fetch: unset.fetch,
      matterId: "matter-1",
      name: "Mine",
      source: sourceFor(unset.fetch),
    });
    expect(unset.sent.at(-1)?.body).toEqual({ name: "Mine" });
  });

  test("a new task can be sent without a name", async () => {
    const { fetch, sent } = recording({ entityId: "task-12" });
    const created = await createTask({
      intent: createPutIntent(() => "task-request"),
      dueDate: null,
      fetch,
      matterId: "matter-1",
      name: "",
      source: sourceFor(fetch),
    });
    expect(created.isOk() ? created.value : null).toBe("task-12");
    expect(sent).toEqual([
      {
        body: { name: "" },
        method: "PUT",
        url: "https://stella.example.com/v1/tasks/matter-1",
      },
    ]);
  });

  test("only chosen people who can open the matter get a new task, in the list's order", () => {
    const members = [
      { userId: "user-3", user: { id: "user-3", name: "Member Three" } },
      { userId: "user-1", user: { id: "user-1", name: "Member One" } },
      { userId: "user-2", user: null },
    ];
    expect(
      chosenAssignees(new Set(["user-1", "user-3", "user-9"]), members),
    ).toEqual(["user-3", "user-1"]);
    expect(chosenAssignees(new Set(), members)).toEqual([]);
    expect(chosenAssignees(new Set(["user-1"]), [])).toEqual([]);
  });

  test("an assignee who can no longer open the matter is told apart from the people offered", () => {
    const assignees = [
      { userId: "user-1", name: "Person One" },
      { userId: "user-9", name: "Person Nine" },
    ];
    expect(
      assigneesWithoutAccess(assignees, [
        { userId: "user-1" },
        { userId: "user-2" },
      ]),
    ).toEqual([{ userId: "user-9", name: "Person Nine" }]);
  });

  test("a new task leaves its assignees to the server only when there is no list of people", () => {
    const members = [
      { userId: "user-1", user: { id: "user-1", name: "Member One" } },
      { userId: "user-2", user: null },
    ];
    const chosen = new Set(["user-2"]);
    expect(newTaskAssignees(chosen, Result.ok(members))).toEqual(["user-2"]);
    expect(newTaskAssignees(new Set(), Result.ok(members))).toEqual([]);
    expect(newTaskAssignees(chosen, null)).toBeUndefined();
    expect(
      newTaskAssignees(
        chosen,
        Result.err(
          new ApiRequestError({ message: "Bad gateway", status: 502 }),
        ),
      ),
    ).toBeUndefined();
  });

  test("a new task's due day is the picked day, else the preset, else none", () => {
    const today = Temporal.PlainDate.from("2026-12-31");
    expect(chosenDueDate({ days: null, picked: "2027-02-14" }, today)).toBe(
      "2027-02-14",
    );
    expect(chosenDueDate({ days: 1, picked: null }, today)).toBe("2027-01-01");
    expect(chosenDueDate({ days: 0, picked: null }, today)).toBe("2026-12-31");
    expect(chosenDueDate({ days: null, picked: null }, today)).toBeNull();
  });
});

test("a lost task response replays the submitted task, then a new Add gets a fresh key", async () => {
  let sequence = 0;
  const intent = createPutIntent(() => String(++sequence));
  const keys: (string | null)[] = [];
  const committed = new Map<string, string>();
  const fetch: Fetch = async (_url, init) => {
    const key = new Headers(init?.headers).get("Idempotency-Key");
    keys.push(key);
    if (key === null) {
      return new Response(null, { status: 400 });
    }
    const entityId = committed.get(key) ?? `task-${committed.size + 1}`;
    committed.set(key, entityId);
    if (keys.length === 1) {
      throw new TypeError("response lost after commit");
    }
    return Response.json({ entityId });
  };
  const source = sourceFor(fetch);
  const input = {
    name: "Prepare filing",
    assigneeIds: ["b", "a"],
    matterId: "matter-1",
    dueDate: null,
    fetch,
    source,
    intent,
  };
  expect((await createTask(input)).isErr()).toBe(true);
  const retry = await createTask({ ...input, assigneeIds: ["a", "b"] });
  expect(retry.isOk() && retry.value).toBe("task-1");
  expect(committed.size).toBe(1);
  const next = await createTask(input);
  expect(next.isOk() && next.value).toBe("task-2");
  expect(keys).toEqual(["1", "1", "2"]);
});

test("task intent includes the matter and distinguishes implicit assignment from nobody", async () => {
  let sequence = 0;
  const intent = createPutIntent(() => String(++sequence));
  const keys: (string | null)[] = [];
  const fetch: Fetch = async (_url, init) => {
    keys.push(new Headers(init?.headers).get("Idempotency-Key"));
    return new Response(null, { status: 503 });
  };
  const input = {
    name: "",
    matterId: "one",
    dueDate: null,
    fetch,
    source: sourceFor(fetch),
    intent,
  };
  await createTask(input);
  await createTask({ ...input, matterId: "two" });
  await createTask({ ...input, assigneeIds: [] });
  await createTask({ ...input, dueDate: "2026-10-10" });
  await createTask(input);
  expect(keys).toEqual(["1", "2", "3", "4", "1"]);
});

test("a late acknowledgement cannot retire an identical retry in a new form session", () => {
  let sequence = 0;
  const intent = createPutIntent(() => String(++sequence));
  const path = `${SESSION.serverUrl}/v1/tasks/matter-1`;
  const body = { name: "Review" };
  const old = intent.prepare(SESSION, path, body);
  intent.reset();
  const current = intent.prepare(SESSION, path, body);
  old.acknowledge();
  expect(current.key).not.toBe(old.key);
  expect(intent.prepare(SESSION, path, body).key).toBe(current.key);
  const next = { ...SESSION, signInId: "sign-in-2" };
  expect(intent.prepare(next, path, body).key).not.toBe(current.key);
});
