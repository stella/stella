import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { Temporal } from "temporal-polyfill/full";

import { SignedOutError } from "@/connection/errors";
import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { pickedDay, pickerDate } from "./picked-day";
import {
  settleTaskEdit,
  taskDraft,
  taskDraftOver,
  taskDueControl,
  taskDueEmphasis,
  taskNameChange,
} from "./task-edit";
import {
  createTaskWriter,
  deleteTask,
  dueChoiceOf,
  isTaskOutdated,
  readTask,
  taskChangeBody,
  taskDueCalendar,
  taskLinks,
  taskVersion,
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

const READ_AT = "2028-03-01T10:00:00.000Z";
const SAVED = { success: true, updatedAt: "2028-03-01T10:00:01.000Z" };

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
    const { request, sent } = server(SAVED);
    const saved = await updateTask({
      ...request,
      expectedUpdatedAt: READ_AT,
      change: { type: "dueDate", value: "2026-11-20" },
      taskId: "task-1",
    });
    expect(saved.isOk()).toBe(true);
    expect(sent).toEqual([
      {
        route: "PATCH /v1/tasks/matter%2F1",
        body: {
          taskId: "task-1",
          expectedUpdatedAt: READ_AT,
          dueDate: "2026-11-20",
        },
      },
    ]);
  });

  test("clearing a task name sends an empty name", async () => {
    const { request, sent } = server(SAVED);
    const saved = await updateTask({
      ...request,
      expectedUpdatedAt: READ_AT,
      change: { type: "name", value: "" },
      taskId: "task-1",
    });
    expect(saved.isOk()).toBe(true);
    expect(sent).toEqual([
      {
        route: "PATCH /v1/tasks/matter%2F1",
        body: { taskId: "task-1", expectedUpdatedAt: READ_AT, name: "" },
      },
    ]);
  });

  test("a refusal keeps the server's reason", async () => {
    const { request } = server({ message: "Task is read-only" }, 409);
    const saved = await updateTask({
      ...request,
      expectedUpdatedAt: READ_AT,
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

  const iosDue = (dueDate: () => string | null) => {
    let picking = false;
    const selections: (string | null)[] = [];
    const row = (disabled = false) => {
      const field = taskDueControl({
        platform: "ios",
        today: Temporal.PlainDate.from("2028-03-25"),
        disabled,
        dueDate: dueDate(),
        picking,
        setPicking: (open) => {
          picking = open;
        },
        onChange: (day) => {
          selections.push(day);
        },
      });
      return field.type === "inline"
        ? field
        : panic("Due must open the calendar directly on iOS");
    };
    return { row, selections };
  };

  test("the first iOS Due tap opens the calendar, another tap dismisses it without writing", () => {
    const { row, selections } = iosDue(() => null);
    row(true).onPress();
    expect(row().calendar).toBeNull();
    row().onPress();
    expect(row().calendar?.day).toBe("2028-03-25");
    expect(row().shortcuts.map(({ key }) => key)).not.toContain("none");
    row().onPress();
    expect(row().calendar).toBeNull();
    expect(selections).toEqual([]);
  });

  test("iOS Due selections and clearing survive reopening the task", async () => {
    const { request } = server(SAVED);
    const clock = { timeZone: "Europe/Prague", plainTime: "12:00" };
    const stored = {
      id: taskId,
      dueDate: initial.saved.dueDate,
      createdAt: READ_AT,
      updatedAt: null,
    };
    const writes: unknown[] = [];
    const fetch: Fetch = async (input, init) => {
      if (init?.method === "PATCH") {
        expect(input).toBe(`${SESSION.serverUrl}/v1/tasks/matter%2F1`);
        if (typeof init.body !== "string") {
          return Response.json({}, { status: 400 });
        }
        const body: unknown = JSON.parse(init.body);
        writes.push(body);
        if (
          typeof body !== "object" ||
          body === null ||
          !("taskId" in body) ||
          body.taskId !== taskId ||
          !("dueDate" in body) ||
          (body.dueDate !== null && typeof body.dueDate !== "string")
        ) {
          return Response.json({}, { status: 400 });
        }
        stored.dueDate = body.dueDate;
        return Response.json(SAVED);
      }
      expect(input).toBe(`${SESSION.serverUrl}/v1/tasks/matter%2F1/${taskId}`);
      return Response.json(stored);
    };
    const target = { ...request, taskId, fetch };
    let draft = initial;
    const { row, selections } = iosDue(() => draft.saved.dueDate);
    for (const day of ["2028-03-25", "2028-03-26", "2028-04-04", null]) {
      row().onPress();
      const open = row();
      const calendar = open.calendar ?? panic("Expected an open calendar");
      expect(calendar.day).toBe(stored.dueDate ?? "2028-03-25");
      if (day === null || day === "2028-03-25") {
        const key = day === null ? "none" : "today";
        open.shortcuts.find((choice) => choice.key === key)?.choose();
      } else {
        calendar.onChange(pickedDay(pickerDate(day, clock), clock));
      }
      expect(row().calendar).toBeNull();
      expect(selections).toEqual([day]);
      const value = selections.pop();
      if (value === undefined) {
        panic("The picker did not emit a date");
      }
      const change = { type: "dueDate", value } as const;
      const saved = await updateTask({
        ...target,
        expectedUpdatedAt: READ_AT,
        change,
      });
      expect(saved.isOk()).toBe(true);
      draft = settleTaskEdit(draft, { saved, submitted: draft.name, change });
      expect(draft.saved.dueDate).toBe(day);
      const reopened = await readTask(target);
      if (reopened.isErr()) {
        throw reopened.error;
      }
      expect(reopened.value.dueDate).toBe(day);
    }
    expect(writes).toEqual([
      { taskId, expectedUpdatedAt: READ_AT, dueDate: "2028-03-25" },
      { taskId, expectedUpdatedAt: READ_AT, dueDate: "2028-03-26" },
      { taskId, expectedUpdatedAt: READ_AT, dueDate: "2028-04-04" },
      { taskId, expectedUpdatedAt: READ_AT, dueDate: null },
    ]);
  });

  test("a rejected calendar edit leaves the original overdue date selectable", async () => {
    const draft = taskDraft({ ...initial.saved, dueDate: "2026-10-01" });
    const { request } = server({ message: "Read-only" }, 409);
    const change = { type: "dueDate", value: null } as const;
    const saved = await updateTask({
      ...request,
      expectedUpdatedAt: READ_AT,
      taskId,
      change,
    });
    expect(saved.isErr()).toBe(true);
    const result = settleTaskEdit(draft, {
      change,
      submitted: draft.name,
      saved,
    });
    expect(
      taskDueCalendar(
        result.saved.dueDate,
        Temporal.PlainDate.from("2026-10-28"),
      ),
    ).toEqual({
      day: "2026-10-01",
      earliest: "2026-10-01",
    });
  });

  test("read again after a conflict, a typed name stays and another's rename is told", () => {
    const typed = { ...initial, name: { text: "Mine", issue: null } };
    const elsewhere = { ...initial.saved, status: "done" };
    expect(taskDraftOver(typed, elsewhere)).toEqual({
      saved: elsewhere,
      name: { text: "Mine", issue: "unsaved" },
    });
    const renamed = { ...initial.saved, name: "Theirs" };
    expect(taskDraftOver(typed, renamed)).toEqual({
      saved: renamed,
      name: { text: "Mine", issue: "renamed" },
    });
    expect(
      taskDraftOver(taskDraftOver(typed, renamed), {
        ...renamed,
        priority: "high",
      }).name.issue,
    ).toBe("renamed");
    expect(taskDraftOver(initial, renamed)).toEqual(taskDraft(renamed));
    expect(
      taskDraftOver(typed, { ...initial.saved, name: "Mine" }).name.issue,
    ).toBeNull();
  });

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
          saved: await updateTask({
            ...refused.request,
            expectedUpdatedAt: READ_AT,
            taskId,
            change,
          }),
        },
      );
      expect(failed.saved.name).toBe("Original");
      expect(failed.name.text).toBe(text);
      expect(failed.name.issue).toMatchObject({ _tag: "ApiRequestError" });

      const online = server(SAVED);
      const status = { type: "status", value: "in_review" } as const;
      const updated = settleTaskEdit(failed, {
        change: status,
        submitted: failed.name,
        saved: await updateTask({
          ...online.request,
          expectedUpdatedAt: READ_AT,
          taskId,
          change: status,
        }),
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
        saved: await updateTask({
          ...online.request,
          expectedUpdatedAt: READ_AT,
          taskId,
          change: retry,
        }),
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
      const first = server(SAVED, status);
      const submitted = { text: "First", issue: null };
      const change = { type: "name", value: submitted.text } as const;
      const pending = updateTask({
        ...first.request,
        expectedUpdatedAt: READ_AT,
        taskId,
        change,
      });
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
      const online = server(SAVED);
      const final = settleTaskEdit(next, {
        change: retry,
        submitted: next.name,
        saved: await updateTask({
          ...online.request,
          expectedUpdatedAt: READ_AT,
          taskId,
          change: retry,
        }),
      });
      expect(online.sent.map(({ body }) => body)).toEqual([
        { taskId, expectedUpdatedAt: READ_AT, name: "Second" },
      ]);
      expect(final.saved.name).toBe("Second");
      expect(final.name.issue).toBeNull();
    },
  );

  test.each([200, 409])(
    "an earlier rename returning %i cannot replace later input, even the same text",
    async (status) => {
      const submitted = { text: "  Revised ", issue: null };
      const { request } = server(SAVED, status);
      const change = { type: "name", value: "Revised" } as const;
      const pending = updateTask({
        ...request,
        expectedUpdatedAt: READ_AT,
        taskId,
        change,
      });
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

/** A task server that refuses a change to any version but its own. */
const versionedServer = () => {
  let tick = 0;
  const stored: Record<string, unknown> = {
    id: "task-1",
    status: "open",
    priority: "none",
    createdAt: READ_AT,
    updatedAt: null,
  };
  const version = () => stored["updatedAt"] ?? stored["createdAt"];
  const fetch: Fetch = async (_input, init) => {
    if (init?.method !== "PATCH") {
      return Response.json(stored);
    }
    const {
      expectedUpdatedAt,
      taskId: _id,
      ...fields
    } = JSON.parse(typeof init.body === "string" ? init.body : "{}");
    if (expectedUpdatedAt === undefined) {
      return Response.json({ message: "Invalid request" }, { status: 422 });
    }
    if (expectedUpdatedAt !== version()) {
      return Response.json({ code: "version_conflict" }, { status: 409 });
    }
    tick += 1;
    const updatedAt = `2028-03-01T10:00:0${String(tick)}.000Z`;
    Object.assign(stored, fields, { updatedAt });
    return Response.json({ success: true, updatedAt });
  };
  const target = { ...server({}).request, fetch, taskId: "task-1" };
  const open = async () => {
    const read = await readTask(target);
    if (read.isErr()) {
      throw read.error;
    }
    return createTaskWriter({ ...target, version: taskVersion(read.value) });
  };
  return { open, stored };
};

describe("saving changes on the version read", () => {
  test("changes made in turn or at once are all kept, and so is an undo", async () => {
    const { open, stored } = versionedServer();
    const writer = await open();
    const both = await Promise.all([
      writer.save({ type: "status", value: "done" }),
      writer.save({ type: "priority", value: "high" }),
    ]);
    expect(both.every((saved) => saved.isOk())).toBe(true);
    expect(stored).toMatchObject({ status: "done", priority: "high" });
    const undone = await writer.save({ type: "status", value: "open" });
    expect(undone.isOk()).toBe(true);
    expect(stored).toMatchObject({ status: "open", priority: "high" });
  });

  test("a list loaded while a save was on its way does not take the version back", async () => {
    const { open, stored } = versionedServer();
    const writer = await open();
    await writer.save({ type: "status", value: "done" });
    const saved = await writer.save({ type: "status", value: "open" }, READ_AT);
    expect(saved.isOk()).toBe(true);
    expect(stored).toMatchObject({ status: "open" });
  });

  test("a later read of a task changed elsewhere lets the same row save", async () => {
    const { open, stored } = versionedServer();
    const [mine, theirs] = [await open(), await open()];
    await theirs.save({ type: "priority", value: "urgent" });
    const refused = await mine.save({ type: "status", value: "done" });
    expect(refused.isErr()).toBe(true);
    const seen = String(stored["updatedAt"]);
    const saved = await mine.save({ type: "status", value: "done" }, seen);
    expect(saved.isOk()).toBe(true);
    expect(stored).toMatchObject({ status: "done", priority: "urgent" });
  });

  test("a task changed elsewhere is refused, and read again it saves", async () => {
    const { open, stored } = versionedServer();
    const [mine, theirs] = [await open(), await open()];
    await theirs.save({ type: "priority", value: "urgent" });
    const refused = await mine.save({ type: "status", value: "done" });
    expect(refused.isErr() && isTaskOutdated(refused.error)).toBe(true);
    expect(stored).toMatchObject({ status: "open", priority: "urgent" });
    const again = await open();
    const saved = await again.save({ type: "status", value: "done" });
    expect(saved.isOk()).toBe(true);
    expect(stored).toMatchObject({ status: "done", priority: "urgent" });
  });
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
      createdAt: READ_AT,
      updatedAt: null,
      name: "Draft the lease",
      status: "in_progress",
      priority: "high",
      dueDate: "2026-11-20",
      readOnly: false,
      assignees: [],
      children: [
        {
          id: "sub-1",
          name: "Check the annex",
          status: "done",
          createdAt: READ_AT,
          updatedAt: null,
        },
      ],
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

test("only open tasks call attention to today or an earlier date", () => {
  const today = Temporal.PlainDate.from("2026-12-28");
  expect(taskDueEmphasis("2026-12-27", today, false)).toBe("overdue");
  expect(taskDueEmphasis("2026-12-28", today, false)).toBe("today");
  expect(taskDueEmphasis("2026-12-29", today, false)).toBeUndefined();
  expect(taskDueEmphasis(null, today, false)).toBeUndefined();
  expect(taskDueEmphasis("2026-12-27", today, true)).toBeUndefined();
  expect(taskDueEmphasis("2026-12-28", today, true)).toBeUndefined();
});
