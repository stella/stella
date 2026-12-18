import type { TestInfo } from "@playwright/test";
import { panic } from "better-result";
import { expect, test } from "bun:test";

import {
  EVIDENCE_ANNOTATION,
  MOCK_ANNOTATION,
  observeFulfillment,
  observeRead,
  readDownload,
  startWorkflow,
} from "../core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  workflowFailures,
} from "../core/workflows";

const passing = Object.values(CORE_WORKFLOW).map((tag) => ({
  tags: [tag],
  expectedStatus: "passed",
  results: [
    {
      status: "passed",
      annotations: REQUIRED_EVIDENCE[tag].map((description) => ({
        type: EVIDENCE_ANNOTATION,
        description,
      })),
    },
  ],
}));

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

test("only real post-write reads and completed downloads count", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.resume], annotations }) ??
    panic("Missing observer");
  const url = () => "http://localhost/v1/entities/m/entity/e/versions";
  const request = () => ({
    method: () => "POST",
    url: () => "http://localhost/v1/desktop-edit-sessions/s/finalize",
  });
  const ok = () => true;
  const serverAddr = async () =>
    await Promise.resolve({ ipAddress: "127.0.0.1", port: 3001 });
  try {
    observeRead("GET", { url, ok: () => false });
    observeRead("GET", {
      ok,
      url: () => "http://localhost/api/auth/get-session",
    });
    observeRead("GET", { ok, url: () => "http://localhost/v1/files/m/url/f" });
    observeRead("POST", { ok, url: () => "http://localhost/v1/workspaces/m/" });
    observeRead("GET", {
      ok,
      url: () => "http://localhost/v1/entities/m/filesystem-tree",
    });
    workflow.response({ request, serverAddr, ok: () => false });
    workflow.navigation({ url, ok: () => false });
    workflow.navigation({ ok, url: () => "about:blank" });
    await readDownload({
      ok,
      body: async () => await Promise.resolve(Buffer.alloc(0)),
    });
    observeFulfillment({
      method: () => "POST",
      url: () => "http://localhost/v1/chat/threads/t/title/suggest",
    });
    expect(annotations).toEqual([]);

    workflow.response({ request, serverAddr, ok });
    observeRead("GET", { url, ok });
    await readDownload({
      ok,
      body: async () => await Promise.resolve(Buffer.from("bytes")),
    });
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
    observeRead("POST", {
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
  observeRead("GET", { url, ok });
  expect(annotations).toHaveLength(count);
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

test("an upload reservation alone cannot prove that the file was saved", async () => {
  const annotations: TestInfo["annotations"] = [];
  const workflow =
    startWorkflow({ tags: [CORE_WORKFLOW.upload], annotations }) ??
    panic("Missing observer");
  const post = (path: string) =>
    workflow.response({
      request: () => ({
        method: () => "POST",
        url: () => `http://localhost/v1/uploads/m/${path}`,
      }),
      ok: () => true,
      serverAddr: async () =>
        await Promise.resolve({ ipAddress: "127.0.0.1", port: 3001 }),
    });
  try {
    post("entity-create/tree");
    post("presign");
    expect(annotations).toEqual([]);
    post("file-id/finalize");
  } finally {
    await workflow.stop();
  }
  expect(annotations).toEqual([
    { type: EVIDENCE_ANNOTATION, description: "upload" },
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
  const read = (status: string) =>
    observeRead("GET", {
      ok: () => true,
      url: () => `${path}?status=${status}`,
    });
  try {
    send("PUT", path, false);
    send("PATCH", path, true);
    read("accepted");
    expect(annotations).toEqual([]);
    send("PUT", path, true);
    read("pending");
    send("PATCH", `${path}/suggestion/s/resolve`, true);
    read("rejected");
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
