import { test } from "bun:test";
import { deepStrictEqual, rejects } from "node:assert";

import { status } from "@/api/http/status";

import { testWriteWorkflow, verifyWrite } from "./write-workflow";

const refusal = { code: 409, response: "conflict" };
const success = { id: 7 };
const scenario = (
  behavior:
    | "persist"
    | "drop"
    | "partial"
    | "alias"
    | "nested-error"
    | "wrong-target"
    | "same"
    | "body-only"
    | "wrong-status"
    | "retry-error",
) => {
  const saved = { id: 7, name: "before" };
  const after = { id: 7, name: behavior === "same" ? "before" : "after" };
  const nested = status(200, status(409, "conflict"));
  const retryResult = behavior === "retry-error" ? refusal : success;
  const subject = {
    handler: (input: string) => {
      if (input === "refuse") {
        if (behavior === "partial") {
          saved.name = "partial";
        }
        if (behavior === "body-only") {
          return refusal;
        }
        return status(behavior === "wrong-status" ? 404 : 409, "conflict");
      }
      if (behavior !== "drop") {
        saved.name = input;
      }
      if (behavior === "wrong-target") {
        saved.id++;
      }
      if (behavior === "alias") {
        saved.name = "unexpected";
        after.name = saved.name;
      }
      if (behavior === "nested-error") {
        return nested;
      }
      return retryResult;
    },
  };
  return {
    subject,
    input: {
      refused: "refuse",
      refusal,
      retry: "after",
      success: behavior === "nested-error" ? nested : retryResult,
      read: async () => saved,
      before: { id: 7, name: "before" },
      after,
    },
  };
};

test("a handler that promises stored receipts cannot use a single successful write as evidence", async () => {
  const { subject, input } = scenario("persist");
  const handler = {
    ...subject,
    config: { effect: "write", idempotency: { type: "replay" } },
  } as const;
  await rejects(
    verifyWrite(handler, async (verify) => await verify(input)),
    /requires stored-response/u,
  );
});

test("an account's own receipt must answer a repeat with the created record", async () => {
  const exercise = async (
    repeated: "same" | "second",
    replay: "same-record" | "stored-response" = "same-record",
  ) => {
    const rows: string[] = [];
    await verifyWrite(
      {
        config: {
          effect: "write",
          idempotency: { type: "replay" },
          accountScope: "account",
        },
        handler: (input: { allowed: boolean }) => {
          if (!input.allowed) {
            return status(409, "conflict");
          }
          if (rows.length === 0 || repeated === "second") {
            rows.push(Bun.randomUUIDv7());
          }
          return { id: rows.at(-1) };
        },
      },
      async (verify) =>
        await verify({
          read: async () => await Promise.resolve([...rows]),
          before: [],
          refused: { allowed: false },
          refusal: { code: 409, response: "conflict" },
          retry: () => ({ allowed: true }),
          replay,
          seededIds: [],
          created: (id) => [id],
        }),
    );
  };
  await exercise("same");
  await rejects(exercise("second"), /unexpected replay response/u);
  await rejects(exercise("same", "stored-response"), /requires same-record/u);
});

test("a split must name both records it stored and what it answers beside them", async () => {
  const exercise = async (mode: "both" | "swapped" | "one" | "beside") => {
    const rows: string[] = [];
    await verifyWrite(
      {
        handler: (input: { allowed: boolean }) => {
          if (!input.allowed) {
            return status(409, "conflict");
          }
          rows.push(Bun.randomUUIDv7(), Bun.randomUUIDv7());
          const ids = mode === "swapped" ? rows.toReversed() : [...rows];
          return {
            group: mode === "beside" ? "other" : "group",
            ids: mode === "one" ? ids.slice(0, 1) : ids,
          };
        },
      },
      async (verify) =>
        await verify({
          read: async () => await Promise.resolve([...rows]),
          before: [],
          refused: { allowed: false },
          refusal: { code: 409, response: "conflict" },
          retry: { allowed: true },
          seededIds: [],
          createdPair: {
            list: "ids",
            beside: { group: "group" },
            state: (first, second) => [first, second],
          },
        }),
    );
  };
  await exercise("both");
  await rejects(exercise("swapped"), /retry did not persist/u);
  await rejects(exercise("one"), /missing generated ID/u);
  await rejects(exercise("beside"), /unexpected creation response/u);
});

test("an answer with stamped times must match the stored record", async () => {
  const exercise = async (answered: "stored" | "invented" | "nothing") => {
    const rows: { savedAt: string }[] = [];
    await verifyWrite(
      {
        handler: (input: { allowed: boolean }) => {
          if (!input.allowed) {
            return status(409, "conflict");
          }
          const row = { savedAt: "2026-01-02T00:00:00.000Z" };
          rows.push(row);
          return answered === "invented" ? { savedAt: "2026-01-01" } : row;
        },
      },
      async (verify) =>
        await verify({
          read: async () => await Promise.resolve(rows.length),
          before: 0,
          refused: { allowed: false },
          refusal: { code: 409, response: "conflict" },
          retry: { allowed: true },
          storedSuccess: async () =>
            await Promise.resolve(
              answered === "nothing" ? undefined : rows.at(0),
            ),
          after: 1,
        }),
    );
  };
  await exercise("stored");
  await rejects(exercise("invented"), /savedAt/u);
  await rejects(exercise("nothing"), /expected a stored answer/u);
});

const successful = scenario("persist");
testWriteWorkflow(
  successful.subject,
  "a refusal preserves the original and a successful retry changes the intended record",
  async (verify) => await verify(successful.input),
);

test("the way out runs after the refusal and cannot make the change itself", async () => {
  const exercise = async (recoverySaves: boolean) => {
    const { subject, input } = scenario("persist");
    const steps: string[] = [];
    await verifyWrite(
      {
        handler: (request: string) => {
          steps.push(request);
          return subject.handler(request);
        },
      },
      async (verify) =>
        await verify({
          ...input,
          recover: async () => {
            steps.push("recover");
            if (recoverySaves) {
              subject.handler("after");
            }
          },
        }),
    );
    return steps;
  };
  deepStrictEqual(await exercise(false), ["refuse", "recover", "after"]);
  await rejects(exercise(true), /recovery changed/u);
});

test("the workflow verifier rejects partial, misplaced or missing writes and wrong responses", async () => {
  const exercise = async (behavior: Parameters<typeof scenario>[0]) => {
    const { subject, input } = scenario(behavior);
    await verifyWrite(subject, async (verify) => await verify(input));
  };
  await rejects(exercise("partial"), /refusal changed/u);
  await rejects(exercise("drop"), /retry did not persist/u);
  await rejects(exercise("wrong-target"), /retry did not persist/u);
  await rejects(exercise("alias"), /retry did not persist/u);
  await rejects(exercise("nested-error"), /retry must succeed/u);
  await rejects(exercise("same"), /retry must change/u);
  await rejects(exercise("body-only"), /unexpected refusal/u);
  await rejects(exercise("wrong-status"), /unexpected refusal/u);
  await rejects(exercise("retry-error"), /retry must succeed/u);
});

test("an audit-only delete cannot pass when the read omits the seeded target", async () => {
  const events: number[] = [];
  const subject = {
    handler: (allowed: boolean) => {
      if (!allowed) {
        return status(409, "conflict");
      }
      events.push(7);
      return { deleted: true };
    },
  };
  await rejects(
    verifyWrite(subject, async (verify) => {
      await verify({
        read: async () => ({ ids: [8], events }),
        before: { ids: [7, 8], events: [] },
        refused: false,
        refusal,
        retry: true,
        success: { deleted: true },
        after: { ids: [8], events: [7] },
      });
    }),
    /read did not match seeded state/u,
  );
});

test("each server failure must trigger its own fault during the expected attempt", async () => {
  const exercise = async (
    phase: "refusal" | "replay",
    mode: "missing" | "early" | "missed" | "hit",
  ) => {
    const fault = { triggered: phase === "refusal" && mode === "early" };
    const unavailable = {
      code: 503,
      response: "unavailable",
      ...(mode === "missing" ? {} : { fault }),
    };
    const saved: string[] = [];
    await verifyWrite(
      {
        handler: ({ retry }: { retry: boolean }) => {
          if (retry && saved.length === 0) {
            saved.push("done");
            if (phase === "replay" && mode === "early") {
              fault.triggered = true;
            }
            return success;
          }
          const attempt = retry ? "replay" : "refusal";
          if (attempt === phase) {
            if (mode === "hit") {
              fault.triggered = true;
            }
            return status(503, "unavailable");
          }
          return status(409, "conflict");
        },
      },
      async (verify) =>
        await verify({
          read: async () => saved,
          before: [],
          refused: { retry: false },
          refusal: phase === "refusal" ? unavailable : refusal,
          retry: () => ({ retry: true }),
          replay: phase === "replay" ? unavailable : refusal,
          success,
          after: ["done"],
        }),
    );
  };
  for (const phase of ["refusal", "replay"] as const) {
    await exercise(phase, "hit");
    await rejects(exercise(phase, "missing"), /requires an injected fault/u);
    await rejects(exercise(phase, "early"), /already triggered/u);
    await rejects(exercise(phase, "missed"), /did not trigger/u);
  }
});

test("a fixture cannot skip the check", async () => {
  await rejects(
    verifyWrite({ handler: () => success }, async () => undefined),
    /await exactly one/u,
  );
});

test("creation binds the response UUID to a newly persisted row", async () => {
  const id = Bun.randomUUIDv7();
  const exercise = async (
    mode:
      | "ok"
      | "other"
      | "drop"
      | "ignore"
      | "alias"
      | "invalid"
      | "reused"
      | "wrapped"
      | "failed",
  ) => {
    const row = { name: "New" };
    const before = mode === "reused" ? [{ id, ...row }] : [];
    const rows = [...before];
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          if (mode === "alias") {
            row.name = "Changed";
          }
          if (mode !== "drop" && mode !== "reused") {
            rows.push({ id, ...row });
          }
          if (mode === "invalid") {
            return { id: "invalid" };
          }
          if (mode === "wrapped") {
            return status(201, { id });
          }
          if (mode === "failed") {
            return status(409, { id });
          }
          return { id: mode === "other" ? Bun.randomUUIDv7() : id };
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          before,
          read: async () => rows,
          seededIds: before.map((item) => item.id),
          created: (returned) => [
            { id: mode === "ignore" ? id : returned, ...row },
          ],
        }),
    );
  };
  await exercise("ok");
  await exercise("wrapped");
  await rejects(exercise("failed"), /creation must succeed/u);
  await rejects(exercise("other"), /retry did not persist/u);
  await rejects(exercise("drop"), /retry did not persist/u);
  await rejects(exercise("ignore"), /include the returned ID/u);
  await rejects(exercise("alias"), /creation oracle changed/u);
  await rejects(exercise("invalid"), /generated UUID/u);
  await rejects(exercise("reused"), /creation reused/u);
});

test("an overwrite with a create event cannot masquerade as an insertion", async () => {
  const id = Bun.randomUUIDv7();
  const before = { codes: { [id]: "Original" }, events: [] };
  const stored = () => ({ codes: { [id]: "Replacement" }, events: [id] });
  let written = false;
  await rejects(
    verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          written = true;
          return { id };
        },
      },
      async (verify) =>
        await verify({
          before,
          refused: false,
          refusal,
          retry: true,
          seededIds: Object.keys(before.codes),
          read: async () => (written ? stored() : before),
          created: (returned) => ({
            codes: { ...before.codes, [returned]: "Replacement" },
            events: [returned],
          }),
        }),
    ),
    /creation reused/u,
  );
});

test("repeat requests use fresh contexts and preserve the first committed effects", async () => {
  const exercise = async (
    mode:
      | "success"
      | "missing"
      | "duplicate"
      | "wrong-status"
      | "lost-first"
      | "reuse",
    replay:
      "same-success" | "stored-response" | typeof refusal = "same-success",
  ) => {
    const events: string[] = [];
    const cached = { allowed: true };
    let attempts = 0;
    await verifyWrite(
      {
        handler: (input: { allowed: boolean }) => {
          if (!input.allowed) {
            return status(409, "conflict");
          }
          attempts++;
          if (
            (attempts === 1 && mode !== "lost-first") ||
            mode === "duplicate" ||
            (attempts === 2 && mode === "lost-first")
          ) {
            events.push("removed");
          }
          if (attempts === 2) {
            if (replay === "stored-response") {
              return Response.json(
                { removed: mode !== "wrong-status" },
                {
                  headers: { "Idempotency-Replayed": "true" },
                },
              );
            }
            if (mode === "missing") {
              return status(404, "missing");
            }
            if (mode === "wrong-status") {
              return status(409, "missing");
            }
          }
          return { removed: true };
        },
      },
      async (verify) =>
        await verify({
          refused: { allowed: false },
          refusal,
          retry: () => (mode === "reuse" ? cached : { allowed: true }),
          replay,
          before: [],
          success: { removed: true },
          after: ["removed"],
          read: async () => events,
        }),
    );
    deepStrictEqual(attempts, 2);
  };
  await exercise("success");
  await exercise("success", "stored-response");
  await rejects(
    exercise("wrong-status", "stored-response"),
    /unexpected replay body/u,
  );
  await rejects(exercise("duplicate", "stored-response"), /replay changed/u);
  const missing = { code: 404, response: "missing" };
  await exercise("missing", missing);
  await rejects(exercise("reuse"), /fresh request context/u);
  await rejects(exercise("duplicate"), /replay changed/u);
  await rejects(exercise("wrong-status", missing), /unexpected replay/u);
  await rejects(exercise("lost-first"), /retry did not persist/u);
  await rejects(
    exercise("success", { code: 200, response: "ok" }),
    /expected an HTTP refusal/u,
  );
});

test("creation checks a named ID and the entire response against persisted state", async () => {
  const id = Bun.randomUUIDv7();
  const other = Bun.randomUUIDv7();
  const exercise = async (result: unknown, seededIds: string[] = []) => {
    const rows = [...seededIds];
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          rows.push(id);
          return result;
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => rows,
          before: seededIds,
          seededIds,
          created: (returned) => [...seededIds, returned],
          createdResponse: {
            idKey: "key",
            expected: (key) => ({ key, keys: [key] }),
          },
        }),
    );
  };
  const expected = { key: id, keys: [id] };
  await exercise(expected);
  await rejects(exercise({ id }), /missing generated ID/u);
  await rejects(exercise({ key: "bad", keys: ["bad"] }), /generated UUID/u);
  await rejects(exercise(expected, [id]), /creation reused/u);
  await rejects(
    exercise({ key: id, keys: [other] }),
    /unexpected creation response/u,
  );
  await rejects(
    exercise({ ...expected, extra: true }),
    /unexpected creation response/u,
  );
  await rejects(
    exercise({ key: other, keys: [other] }),
    /retry did not persist/u,
  );
});

test("a creation nested in the answer is found there, alone and with a matching ID", async () => {
  const id = Bun.randomUUIDv7();
  const exercise = async (
    result: unknown,
    expected: (key: string) => unknown,
    idIn: string | readonly string[] = "made",
  ) => {
    const rows: string[] = [];
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          rows.push(id);
          return result;
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => rows,
          before: [],
          seededIds: [],
          created: (returned) => [returned],
          createdResponse: { idKey: "id", idIn, expected },
        }),
    );
  };
  await exercise({ made: { id } }, (key) => ({ made: { id: key } }));
  await exercise({ made: [{ id }] }, (key) => ({ made: [{ id: key }] }));
  const one = (key: string) => ({ made: [{ id: key }] });
  await rejects(exercise({ id }, one), /missing generated ID/u);
  await rejects(exercise({ made: [] }, one), /missing generated ID/u);
  await rejects(
    exercise({ made: [{ id }, { id }] }, one),
    /missing generated ID/u,
  );
  await rejects(
    exercise({ made: [{ id }], more: true }, one),
    /unexpected creation response/u,
  );
  const deep = (key: string) => ({ kept: true, made: { row: { id: key } } });
  await exercise(deep(id), deep, ["made", "row"]);
  await rejects(
    exercise({ kept: true, made: { id } }, deep, ["made", "row"]),
    /missing generated ID/u,
  );
  await rejects(
    exercise({ ...deep(id), kept: false }, deep, ["made", "row"]),
    /unexpected creation response/u,
  );
});

test("an answer of whole rows is completed only with their stored columns", async () => {
  const id = Bun.randomUUIDv7();
  const jobId = Bun.randomUUIDv7();
  const answer = { book: { id, label: "Created" }, job: { id: jobId } };
  const storedJob = { job: { id: jobId } };
  const exercise = async (
    result: unknown,
    stored: Record<string, Record<string, unknown>> = storedJob,
  ) => {
    const rows: string[] = [];
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          rows.push(id);
          return result;
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => rows,
          before: [],
          seededIds: [],
          created: (returned) => [returned],
          createdResponse: {
            idKey: "book",
            expected: (returned) => ({
              book: { id: returned, label: "Created" },
              job: {},
            }),
            readStoredRows: async (returned) => {
              deepStrictEqual(returned, id);
              return stored;
            },
          },
        }),
    );
  };
  await exercise(answer);
  await rejects(exercise({ ...answer, book: {} }), /generated UUID/u);
  await rejects(
    exercise({ ...answer, job: { id: Bun.randomUUIDv7() } }),
    /unexpected creation response/u,
  );
  await rejects(
    exercise({ ...answer, book: { id, label: "Another" } }),
    /unexpected creation response/u,
  );
  await rejects(
    exercise(answer, { book: { label: "Created" } }),
    /omit the generated columns/u,
  );
  await rejects(exercise(answer, { page: {} }), /no row page/u);
  await rejects(exercise(answer, {}), /columns of a returned row/u);
});

test("a document creation receipt must name its persisted file field", async () => {
  const entityId = Bun.randomUUIDv7();
  const fieldId = Bun.randomUUIDv7();
  const exercise = async (returned: string) => {
    const saved = new Map<string, string>();
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          saved.set(entityId, fieldId);
          return { entityId, fieldId: returned };
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => saved,
          before: new Map(),
          seededIds: [],
          created: (id) => new Map([[id, fieldId]]),
          createdResponse: {
            idKey: "entityId",
            expected: (id) => ({ entityId: id }),
            readStoredFieldId: async (id) => saved.get(id) ?? "",
          },
        }),
    );
  };
  await exercise(fieldId);
  await rejects(exercise(Bun.randomUUIDv7()), /unexpected creation response/u);
});

test("an answer naming several created records must match each persisted ID", async () => {
  const listId = Bun.randomUUIDv7();
  const documentId = Bun.randomUUIDv7();
  const exercise = async (returned: string, stored: string) => {
    const saved = new Map<string, string>();
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          saved.set(listId, stored);
          return { listId, documentId: returned };
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => saved,
          before: new Map(),
          seededIds: [],
          created: (id) => new Map([[id, stored]]),
          createdResponse: {
            idKey: "listId",
            expected: (id) => ({ listId: id }),
            readStoredIds: async (id) => ({ documentId: saved.get(id) ?? "" }),
          },
        }),
    );
  };
  await exercise(documentId, documentId);
  await rejects(
    exercise(Bun.randomUUIDv7(), documentId),
    /unexpected creation response/u,
  );
  await rejects(exercise(listId, listId), /expected distinct persisted IDs/u);
});

test("a finalization receipt must name the stored file and contain only the declared result", async () => {
  const entityId = Bun.randomUUIDv7();
  const fileId = Bun.randomUUIDv7();
  const finalizedResult = { entityId, fileId };
  const exercise = async (answer: unknown) => {
    const saved = new Map<string, string>();
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          saved.set(entityId, fileId);
          return answer;
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => saved,
          before: new Map(),
          seededIds: [],
          created: (id) => new Map([[id, fileId]]),
          createdResponse: {
            idIn: "finalizedResult",
            idKey: "entityId",
            expected: (id) => ({ finalizedResult: { entityId: id } }),
            readStoredRows: async (id) => ({
              finalizedResult: { fileId: saved.get(id) },
            }),
          },
        }),
    );
  };
  await exercise({ finalizedResult });
  await rejects(exercise(finalizedResult), /missing generated ID/u);
  await rejects(
    exercise({ finalizedResult, extra: true }),
    /unexpected creation response/u,
  );
  await rejects(
    exercise({ finalizedResult: { entityId, fileId: Bun.randomUUIDv7() } }),
    /unexpected creation response/u,
  );
});

test("creation binds exactly the stored timestamps to the returned ID without accepting other stored fields", async () => {
  const id = Bun.randomUUIDv7();
  const createdAt = new Date("2026-03-01T10:00:00Z");
  const updatedAt = new Date("2026-03-01T10:05:00Z");
  const created = { id, label: "Created", createdAt };
  const expected = { ...created, updatedAt };
  type Creation = typeof created & { updatedAt?: Date };
  const exercise = async (result: Creation, stored: Creation = expected) => {
    const rows: string[] = [];
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          rows.push(id);
          return result;
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => rows,
          before: [],
          seededIds: [],
          created: (returned) => [returned],
          createdResponse: {
            idKey: "id",
            expected: (returned) => ({ id: returned, label: "Created" }),
            readStoredTimestamps: async (returned) => {
              deepStrictEqual(returned, id);
              return { ...stored, label: "Unexpected" };
            },
          },
        }),
    );
  };
  await exercise(expected);
  await exercise(created, created);
  await rejects(exercise(created, expected), /unexpected creation response/u);
  await rejects(exercise(expected, created), /unexpected creation response/u);
  const invalidCreation = { ...created, createdAt: new Date(Number.NaN) };
  await rejects(
    exercise(invalidCreation, invalidCreation),
    /invalid stored createdAt/u,
  );
  await rejects(
    exercise({ ...expected, createdAt: updatedAt }),
    /unexpected creation response/u,
  );
  await rejects(
    exercise({ ...expected, updatedAt: createdAt }),
    /unexpected creation response/u,
  );
  await rejects(
    exercise({ ...expected, label: "Unexpected" }),
    /unexpected creation response/u,
  );
  for (const field of ["createdAt", "updatedAt"]) {
    const invalid = { ...expected, [field]: new Date(Number.NaN) };
    await rejects(exercise(invalid, invalid), /invalid stored/u);
  }
});

test("a stored creation receipt must repeat the original status and ID without another insert", async () => {
  const exercise = async (
    mode:
      | "ok"
      | "direct"
      | "same-request"
      | "changed-key"
      | "no-header"
      | "wrong-status"
      | "wrong-id"
      | "wrong-date"
      | "duplicate",
  ) => {
    const rows: string[] = [];
    const id = Bun.randomUUIDv7();
    const createdAt = new Date("2026-03-01T10:00:00Z");
    const updatedAt = new Date("2026-03-01T10:05:00Z");
    const makeRequest = () =>
      new Request("https://example.test/items", { method: "PUT" });
    const first = makeRequest();
    const seen: (string | null)[] = [];
    await verifyWrite(
      {
        config: { effect: "write", idempotency: { type: "replay" } },
        handler: ({
          allowed,
          request,
        }: {
          allowed: boolean;
          request: Request;
        }) => {
          if (!allowed) {
            return status(409, "conflict");
          }
          seen.push(request.headers.get("Idempotency-Key"));
          if (rows.length === 0) {
            rows.push(id);
            return status(201, { id, createdAt, updatedAt });
          }
          if (mode === "direct") {
            return status(201, { id, createdAt, updatedAt });
          }
          if (mode === "duplicate") {
            rows.push(Bun.randomUUIDv7());
          }
          return Response.json(
            {
              id: mode === "wrong-id" ? Bun.randomUUIDv7() : id,
              createdAt: createdAt.toISOString(),
              updatedAt: (mode === "wrong-date"
                ? createdAt
                : updatedAt
              ).toISOString(),
            },
            {
              status: mode === "wrong-status" ? 200 : 201,
              headers:
                mode === "no-header" ? {} : { "Idempotency-Replayed": "true" },
            },
          );
        },
      },
      async (verify) =>
        await verify({
          refused: { allowed: false, request: makeRequest() },
          refusal,
          retry: () => {
            const request =
              seen.length === 0 || mode === "same-request"
                ? first
                : makeRequest();
            if (mode === "changed-key" && seen.length > 0) {
              request.headers.set("Idempotency-Key", "different");
            }
            return { allowed: true, request };
          },
          replay: "stored-response",
          read: async () => rows,
          before: [],
          seededIds: [],
          created: (returned) => [returned],
          createdResponse: {
            idKey: "id",
            expected: (returned) => ({ id: returned }),
            readStoredTimestamps: async () => ({ createdAt, updatedAt }),
          },
        }),
    );
    const key = first.headers.get("Idempotency-Key");
    deepStrictEqual(typeof key, "string");
    deepStrictEqual(seen, [key, key]);
  };
  await exercise("ok");
  await rejects(exercise("same-request"), /fresh Request/u);
  await rejects(exercise("changed-key"), /changed the idempotency key/u);
  await rejects(exercise("direct"), /expected a stored response/u);
  await rejects(exercise("no-header"), /missing replay header/u);
  await rejects(exercise("wrong-status"), /unexpected replay status/u);
  await rejects(exercise("wrong-id"), /unexpected replay body/u);
  await rejects(exercise("wrong-date"), /unexpected replay body/u);
  await rejects(exercise("duplicate"), /replay changed/u);
});

test("linked creations require two fresh, distinct IDs and both persisted roles", async () => {
  const first = Bun.randomUUIDv7();
  const second = Bun.randomUUIDv7();
  const existing = Bun.randomUUIDv7();
  const exercise = async (
    replacement: string,
    state: (credit: string, draft: string) => string[],
  ) => {
    const rows = [existing];
    await verifyWrite(
      {
        handler: (retry: boolean) => {
          if (!retry) {
            return status(409, "conflict");
          }
          rows.push(first, second);
          return { credit: first, replacement };
        },
      },
      async (verify) =>
        await verify({
          refused: false,
          refusal,
          retry: true,
          read: async () => rows,
          before: [existing],
          seededIds: [existing],
          createdPair: { keys: ["credit", "replacement"], state },
        }),
    );
  };
  const expected = (credit: string, draft: string) => [existing, credit, draft];
  await exercise(second, expected);
  await rejects(exercise(first, expected), /reused the first ID/u);
  await rejects(exercise(existing, expected), /reused a seeded ID/u);
  await rejects(exercise("invalid", expected), /second generated UUID/u);
  await rejects(
    exercise(second, (credit) => [existing, credit, second]),
    /include the second ID/u,
  );
  await rejects(
    exercise(second, (_, draft) => [existing, first, draft]),
    /include the first ID/u,
  );
  await rejects(
    exercise(second, (credit, draft) => [existing, draft, credit]),
    /retry did not persist/u,
  );
});
