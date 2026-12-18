import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { Temporal } from "temporal-polyfill/full";

import { SignedOutError } from "@/connection/errors";
import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { settleTaskEdit, taskDraft, taskNameChange } from "./task-edit";
import {
  deleteTask,
  dueChoiceOf,
  readTask,
  taskChangeBody,
  taskLinks,
  updateTask,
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

/** A server answering every call with `answer` and `status`, recording each. */
const server = (answer: unknown, status = 200) => {
  const sent: { route: string; body: unknown }[] = [];
  const fetch: Fetch = async (input, init) => {
    sent.push({
      route: `${init?.method ?? "GET"} ${input.replace(SESSION.serverUrl, "")}`,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Response.json(answer, { status });
  };
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const source = createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
  return { request: { fetch, matterId: "matter/1", source }, sent };
};

describe("changing a task", () => {
  test("each change sends only its own field, a cleared due date as null", () => {
    expect(taskChangeBody({ type: "name", value: "File the reply" })).toEqual({
      name: "File the reply",
    });
    expect(taskChangeBody({ type: "status", value: "in_review" })).toEqual({
      status: "in_review",
    });
    expect(taskChangeBody({ type: "priority", value: "urgent" })).toEqual({
      priority: "urgent",
    });
    expect(taskChangeBody({ type: "dueDate", value: null })).toEqual({
      dueDate: null,
    });
  });

  test("goes to the matter's task update with the task named in the body", async () => {
    const { request, sent } = server({});
    const saved = await updateTask({
      ...request,
      change: { type: "dueDate", value: "2026-11-20" },
      taskId: "task-1",
    });
    expect(saved.isOk()).toBe(true);
    expect(sent).toEqual([
      {
        route: "PATCH /v1/tasks/matter%2F1",
        body: { taskId: "task-1", dueDate: "2026-11-20" },
      },
    ]);
  });

  test("clearing a task name sends an empty name", async () => {
    const { request, sent } = server({});
    const saved = await updateTask({
      ...request,
      change: { type: "name", value: "" },
      taskId: "task-1",
    });
    expect(saved.isOk()).toBe(true);
    expect(sent).toEqual([
      {
        route: "PATCH /v1/tasks/matter%2F1",
        body: { taskId: "task-1", name: "" },
      },
    ]);
  });

  test("a refusal keeps the server's reason", async () => {
    const { request } = server({ message: "Task is read-only" }, 409);
    const saved = await updateTask({
      ...request,
      change: { type: "name", value: "Renamed" },
      taskId: "task-1",
    });
    expect(
      saved.isErr() && saved.error._tag === "ApiRequestError"
        ? { status: saved.error.status, detail: saved.error.detail }
        : "saved",
    ).toEqual({ status: 409, detail: "Task is read-only" });
  });
});

describe("edits in the task sheet", () => {
  const initial = taskDraft({
    name: "Original",
    status: "open",
    priority: "none",
    dueDate: null,
  });
  const taskId = "task-1";

  test("a session expiry preserves the attempted name in the current draft", () => {
    const submitted = { text: "Revised", issue: null };
    const error = new SignedOutError({ message: "Session ended" });
    const expired = settleTaskEdit(
      { ...initial, name: submitted },
      {
        change: { type: "name", value: submitted.text },
        submitted,
        saved: Result.err(error),
      },
    );
    expect(expired.name).toEqual({ text: "Revised", issue: error });
    expect(expired.saved.name).toBe("Original");
  });

  test.each(["  Revised  ", ""])(
    "a refused rename to %s survives a status save and retries the same PATCH",
    async (text) => {
      const submitted = { text, issue: null };
      const change = taskNameChange({ saved: initial.saved.name, text });
      if (change === null) {
        throw new Error("Expected an edit");
      }
      const refused = server({ message: "Temporarily unavailable" }, 503);
      const failed = settleTaskEdit(
        { ...initial, name: submitted },
        {
          change,
          submitted,
          saved: await updateTask({ ...refused.request, taskId, change }),
        },
      );
      expect(failed.saved.name).toBe("Original");
      expect(failed.name.text).toBe(text);
      expect(failed.name.issue).toMatchObject({ _tag: "ApiRequestError" });

      const online = server({});
      const status = { type: "status", value: "in_review" } as const;
      const updated = settleTaskEdit(failed, {
        change: status,
        submitted: failed.name,
        saved: await updateTask({ ...online.request, taskId, change: status }),
      });
      expect(updated.name).toEqual(failed.name);
      const retry = taskNameChange({
        saved: updated.saved.name,
        text: updated.name.text,
      });
      if (retry === null) {
        throw new Error("Expected a retry");
      }
      const retried = settleTaskEdit(updated, {
        change: retry,
        submitted: updated.name,
        saved: await updateTask({ ...online.request, taskId, change: retry }),
      });
      expect(online.sent.at(-1)).toEqual(refused.sent.at(0));
      expect(retried.saved.status).toBe("in_review");
      expect(retried.saved.name).toBe(text.trim());
      expect(retried.name).toEqual({ text: text.trim(), issue: null });
      expect(taskNameChange({ saved: retried.saved.name, text })).toBeNull();
    },
  );

  test.each([200, 409])(
    "a second blur before the first PATCH settles (%i) leaves the latest rename retryable",
    async (status) => {
      const first = server({}, status);
      const submitted = { text: "First", issue: null };
      const change = { type: "name", value: submitted.text } as const;
      const pending = updateTask({ ...first.request, taskId, change });
      const typed = { text: "Second", issue: null };
      const next = settleTaskEdit(
        { ...initial, name: typed },
        {
          change,
          submitted,
          saved: await pending,
        },
      );
      expect(next.name).toEqual({ text: "Second", issue: "unsaved" });
      const retry = taskNameChange({
        saved: next.saved.name,
        text: next.name.text,
      });
      if (retry === null) {
        throw new Error("Expected the newer name to need saving");
      }
      const online = server({});
      const final = settleTaskEdit(next, {
        change: retry,
        submitted: next.name,
        saved: await updateTask({ ...online.request, taskId, change: retry }),
      });
      expect(online.sent.map(({ body }) => body)).toEqual([
        { taskId, name: "Second" },
      ]);
      expect(final.saved.name).toBe("Second");
      expect(final.name.issue).toBeNull();
    },
  );

  test.each([200, 409])(
    "an earlier rename returning %i cannot replace later input, even the same text",
    async (status) => {
      const submitted = { text: "  Revised ", issue: null };
      const { request } = server({}, status);
      const change = { type: "name", value: "Revised" } as const;
      const pending = updateTask({ ...request, taskId, change });
      const later = { ...submitted };
      const settled = settleTaskEdit(
        { ...initial, name: later },
        {
          submitted,
          change,
          saved: await pending,
        },
      );
      expect(settled.name.text).toBe(later.text);
      expect(settled.name.issue).toBe(status === 200 ? null : "unsaved");
      expect(settled.saved.name).toBe(status === 200 ? "Revised" : "Original");
    },
  );
});

describe("deleting a task", () => {
  test("goes to the task's own delete route, never the matter's entity delete", async () => {
    const { request, sent } = server({});
    const deleted = await deleteTask({ ...request, taskId: "task/1" });
    expect(deleted.isOk()).toBe(true);
    expect(sent.map(({ route }) => route)).toEqual([
      "DELETE /v1/tasks/matter%2F1/task%2F1",
    ]);
  });
});

describe("reading a task to edit", () => {
  test("keeps its fields, subtasks and links, deleted links left out", async () => {
    const { request } = server({
      id: "task-1",
      name: "Draft the lease",
      status: "in_progress",
      priority: "high",
      dueDate: "2026-11-20",
      readOnly: false,
      assignees: [],
      children: [{ id: "sub-1", name: "Check the annex", status: "done" }],
      linksAsSource: [
        { targetEntity: { id: "doc-1", name: "Lease.docx", kind: "document" } },
        { targetEntity: null },
      ],
      linksAsTarget: [
        { sourceEntity: { id: "doc-1", name: "Lease.docx", kind: "document" } },
        { sourceEntity: { id: "task-9", name: null, kind: "task" } },
      ],
    });
    const read = await readTask({ ...request, taskId: "task-1" });
    if (read.isErr()) {
      throw read.error;
    }
    expect(read.value).toMatchObject({
      name: "Draft the lease",
      status: "in_progress",
      priority: "high",
      dueDate: "2026-11-20",
      children: [{ id: "sub-1", name: "Check the annex", status: "done" }],
    });
    // An item linked both ways shows once.
    expect(taskLinks(read.value)).toEqual([
      { id: "doc-1", name: "Lease.docx", kind: "document" },
      { id: "task-9", name: null, kind: "task" },
    ]);
  });
});

describe("a task's due choice", () => {
  const TODAY = Temporal.PlainDate.from("2026-10-28");

  test("shows as the preset that gives its day, else as a picked day", () => {
    expect(dueChoiceOf(null, TODAY)).toBe("none");
    expect(dueChoiceOf("2026-10-28", TODAY)).toBe("today");
    expect(dueChoiceOf("2026-10-29", TODAY)).toBe("tomorrow");
    expect(dueChoiceOf("2026-11-04", TODAY)).toBe("nextWeek");
    expect(dueChoiceOf("2026-11-05", TODAY)).toBe("pick");
    expect(dueChoiceOf("2026-10-01", TODAY)).toBe("pick");
  });
});
