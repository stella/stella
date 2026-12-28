import { Result } from "better-result";
import { expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import { planLinkedRecords } from "./linked-records";
import {
  type MatterChoice,
  previewMatters,
  runMatterImport,
} from "./matter-import.logic";
import {
  loadProfile,
  matterReport,
  prepareMatterSource,
  profileReview,
  readMatterSource,
  restoreMatterReport,
} from "./matter-source";

test("independent readers share validation, client matching and creation", async () => {
  const table = await readMatterSource(
    new File(["name,client,reference\nLease,North,007"], "cases.csv"),
  );
  const records = await readMatterSource(
    new File(
      [
        JSON.stringify([
          { id: "a1", client: "North", name: "Lease", reference: "007" },
        ]),
      ],
      "cases.json",
    ),
  );
  const linked = await prepareMatterSource(
    async (input: { key: string; title: string }) =>
      Result.ok({
        headers: ["custom", "party", "code"],
        records: [{ id: input.key, cells: [input.title, "North", "007"] }],
        mapping: { name: 0, client: 1, reference: 2 },
      }),
    { key: "a1", title: "Lease" },
  );
  for (const source of [table, records, linked]) {
    const preview = previewMatters({
      ...source.unwrap(),
      contacts: [{ id: "north", displayName: "North" }],
      existing: [],
    });
    const writes: unknown[] = [];
    const results = await runMatterImport({
      preview,
      onProgress: () => {},
      create: async (matter) => {
        writes.push(matter);
        return { id: "new-id" };
      },
    });
    expect(writes).toEqual([
      { clientId: "north", name: "Lease", reference: "007" },
    ]);
    expect(results[0]).toMatchObject({
      sourceId: source === table ? "2" : "a1",
      status: "created",
      workspaceId: "new-id",
    });
  }
});

test("inconsistent keys align by header and missing values stay empty", async () => {
  const input = [{ name: "One" }, { client: "North", name: "Two" }];
  const source = await readMatterSource(
    new File([JSON.stringify(input)], "data.json"),
  );
  expect(source.unwrap().rows).toEqual([
    ["One", ""],
    ["Two", "North"],
  ]);
});

test("ambiguous source keys and unflattened records are refused before preview", async () => {
  for (const data of [
    [{ id: 1 }, { id: "1" }],
    [{ name: { title: "nested" } }],
    [],
    [{ id: 1e30 }],
  ]) {
    const result = await readMatterSource(
      new File([JSON.stringify(data)], "data.json"),
    );
    expect(result.isErr()).toBe(true);
  }
});

test("table rows retain blank lines and records count from the first object", async () => {
  const table = await readMatterSource(new File(["name\n\nA"], "a.csv"));
  const records = await readMatterSource(
    new File(['[{"name":"A"}]'], "a.json"),
  );
  expect(table.unwrap().rowNumbers.at(-1)).toBe(3);
  expect(records.unwrap().rowNumbers).toEqual([1]);
});

test("profiles follow reordered headers but reject missing or ambiguous fields", () => {
  const profile = {
    version: 1,
    headers: ["X", "Y"],
    mapping: { name: 0, reference: 1, client: -1 },
  };
  expect(loadProfile(profile, ["Y", "X"])).toEqual({
    name: 1,
    reference: 0,
    client: -1,
  });
  expect(loadProfile(profile, ["X", "X", "Y"])).toBeNull();
  expect(loadProfile(profile, ["X"])).toBeNull();
});

test("resume reuses confirmed workspace IDs only for the same organization and file", async () => {
  const data = {
    organizationId: "org",
    inputFingerprint: "file",
    mapping: { name: 0, client: -1, reference: -1 },
  };
  const preview = previewMatters({
    ...data,
    rows: [["A"], ["B"]],
    contacts: [],
    existing: [],
  });
  const controller = new AbortController();
  const results = await runMatterImport({
    preview,
    signal: controller.signal,
    create: async () => {
      controller.abort();
      return { id: "workspace" };
    },
    onProgress: () => {},
  });
  const context = {
    ...data,
    input: matterReport(results, data),
    sourceIds: ["2", "3"],
    headers: ["name"],
    workspaceIds: new Set(["workspace"]),
  };
  const restored = restoreMatterReport({
    ...context,
    input: context.input.map((row) =>
      row.status === "pending" ? { ...row, status: "unconfirmed" } : row,
    ),
  });
  expect(
    previewMatters({
      ...data,
      ...restored,
      rows: [["A"], ["B"]],
      contacts: [],
      existing: [],
    }).map((row) => row.status),
  ).toEqual(["created", "unconfirmed"]);
  expect(restoreMatterReport(context)?.imported.get("2")).toBe("workspace");
  expect(
    restoreMatterReport({ ...context, organizationId: "other" }),
  ).toBeNull();
  expect(
    restoreMatterReport({ ...context, inputFingerprint: "changed" }),
  ).toBeNull();
});

test("source IDs compare the same way when linking related records", async () => {
  const read = async (ids: string[]) =>
    await readMatterSource(
      new File(
        [JSON.stringify(ids.map((id) => ({ id, name: "Lease" })))],
        "input.json",
      ),
    );
  expect((await read(["a", " a "])).isErr()).toBe(true);
  expect((await read([" a "])).unwrap().sourceIds).toEqual(["a"]);
});

test("a single ZIP preserves linked destinations and documents through mapping, preview and report recovery", async () => {
  const archive = new ZipArchive();
  archive.set(
    "matters.json",
    JSON.stringify([
      { id: "lease", name: "Lease", reference: "007", client: "North" },
      { id: "appeal", name: "Appeal" },
    ]),
  );
  archive.set(
    "records.json",
    JSON.stringify([
      { kind: "task", id: "t1", matterId: "appeal", name: "Review" },
      { kind: "document", id: "d1", matterId: "lease", fileName: "Lease.pdf" },
    ]),
  );
  archive.set("documents/Lease.pdf", "bytes");
  const file = new File([await archive.generate()], "migration.ZIP");
  const source = (await readMatterSource(file)).unwrap();
  expect(source.mapping).toEqual({ name: 0, reference: 1, client: 2 });
  const options = {
    ...source,
    existing: [],
    contacts: [{ id: "north", displayName: "North" }],
  };
  const preview = previewMatters(options);
  const creations: string[] = [];
  const results = await runMatterImport({
    preview,
    onProgress: () => {},
    create: async (matter) => {
      creations.push(matter.name);
      return { id: `target-${matter.name}` };
    },
  });
  const context = {
    organizationId: "org",
    inputFingerprint: "file",
    mapping: source.mapping,
  };
  const report = matterReport(results, context);
  const restored = restoreMatterReport({
    ...source,
    ...context,
    input: report,
    workspaceIds: new Set(["target-Lease", "target-Appeal"]),
  });
  if (!restored || !source.linked) {
    expect.unreachable("Package report must restore its linked records");
  }
  const resumed = await runMatterImport({
    preview: previewMatters({ ...options, ...restored }),
    create: async (matter) => {
      creations.push(matter.name);
      return { id: "unexpected" };
    },
    onProgress: () => {},
  });
  expect(creations).toEqual(["Lease", "Appeal"]);
  expect(matterReport(resumed, context)).toEqual(report);
  const linkedInput = {
    manifest: source.linked.records,
    report,
    files: source.linked.files,
    organizationId: "org",
    userId: "user",
    documentsLabel: "Documents",
    matters: [
      { id: "target-Lease", name: "Lease", reference: "007" },
      { id: "target-Appeal", name: "Appeal", reference: null },
    ],
  };
  const missing = await planLinkedRecords({ ...linkedInput, matters: [] });
  expect(missing.isErr()).toBe(true);
  const review = (await planLinkedRecords(linkedInput)).unwrap();
  expect(review.steps.map((step) => step.record.workspaceId)).toEqual([
    "target-Appeal",
    "target-Lease",
  ]);
  expect(review.entries.every((entry) => !entry.createdId)).toBe(true);
  expect(await source.linked.files.at(0)?.text()).toBe("bytes");
});

test("a ZIP without linked rows stays in the matter-only flow and invalid packages fail before review", async () => {
  const archive = new ZipArchive();
  archive.set("matters.json", '[{"id":"only","name":"Matter"}]');
  const source = (
    await readMatterSource(new File([await archive.generate()], "single.zip"))
  ).unwrap();
  expect(source.linked).toBeUndefined();
  expect(source.sourceIds).toEqual(["only"]);
  const bad = await readMatterSource(new File(["invalid"], "bad.zip"));
  expect(bad.isErr()).toBe(true);
});

test("a report restores confirmed reuse and exclusions without treating an archived target as reusable", async () => {
  const mapping = { name: 0, reference: 1, client: -1 };
  const input = {
    sourceIds: ["first", "other"],
    rows: [
      ["Case", "X"],
      ["Case", "X"],
    ],
    existing: [{ id: "one", name: "Case", reference: "X", clientId: null }],
    contacts: [],
    activeIds: new Set(["one"]),
    mapping,
  };
  const target =
    previewMatters(input).at(0)?.match ??
    expect.unreachable("Expected a unique active match");
  const preview = previewMatters({
    ...input,
    choices: new Map<string, MatterChoice>([
      ["first", { kind: "reuse", target }],
      ["other", { kind: "skip" }],
    ]),
  });
  const results = await runMatterImport({
    preview,
    create: async () => expect.unreachable("No new matters"),
    onProgress: () => {},
  });
  const context = { mapping, organizationId: "org", inputFingerprint: "file" };
  const report = matterReport(results, context);
  expect(report.at(0)).toMatchObject({
    status: "created",
    workspaceId: "one",
    reused: true,
  });
  expect(report.at(1)).toMatchObject({ status: "excluded", workspaceId: null });
  const options = {
    ...input,
    ...context,
    workspaceIds: new Set(["one"]),
    headers: ["name", "reference"],
    input: report,
  };
  const restored = restoreMatterReport(options);
  expect(
    previewMatters({ ...input, ...restored }).map((row) => row.status),
  ).toEqual(["created", "excluded"]);
  const archived = restoreMatterReport({ ...options, activeIds: new Set() });
  expect(archived?.held.has("first")).toBe(true);
  expect(archived?.imported.has("first")).toBe(false);
  expect(
    previewMatters({ ...input, ...archived }).map((row) => row.status),
  ).toEqual(["unconfirmed", "excluded"]);
});

test("restoring a report preserves duplicate reuse intent across failed and uncertain submissions", async () => {
  const mapping = { name: 0, reference: -1, client: -1 };
  const sourceIds = ["first", "second"];
  const options = {
    sourceIds,
    rows: [["One"], ["One"]],
    mapping,
    contacts: [],
    existing: [],
  };
  const target =
    previewMatters(options).at(1)?.match ??
    expect.unreachable("Expected an incoming row");
  const selected = new Map<string, MatterChoice>([
    ["second", { kind: "reuse", target }],
  ]);
  const context = { mapping, organizationId: "org", inputFingerprint: "file" };
  const verify = async (failure: "stop" | "unconfirmed") => {
    const results = await runMatterImport({
      preview: previewMatters({ ...options, choices: selected }),
      onProgress: () => {},
      classifyFailure: () => failure,
      create: async () => await Promise.reject(new TypeError("Refused write")),
    });
    const report = matterReport(results, context);
    expect(report.at(1)).toMatchObject({
      status: "pending",
      reuseSourceId: "first",
    });
    const restored = restoreMatterReport({
      ...context,
      sourceIds,
      input: report,
      headers: ["name"],
      workspaceIds: new Set(),
    });
    const retry = previewMatters({ ...options, ...restored });
    expect(retry.at(1)?.status).toBe(
      failure === "stop" ? "reusing" : "unconfirmed",
    );
    const writes: string[] = [];
    const completed = await runMatterImport({
      preview: retry,
      create: async (matter) => {
        writes.push(matter.name);
        return { id: "one" };
      },
      onProgress: () => {},
    });
    expect(writes).toEqual(failure === "stop" ? ["One"] : []);
    if (failure === "stop") {
      expect(completed.at(1)).toMatchObject({
        status: "created",
        workspaceId: "one",
        reused: true,
      });
    }
  };
  await verify("stop");
  await verify("unconfirmed");
});

test("an inactive reused workspace is held without discarding other creation receipts", () => {
  const mapping = { name: 0, reference: -1, client: -1 };
  const context = { organizationId: "org", inputFingerprint: "file", mapping };
  const record = { ...context, status: "created", row: 1 };
  const input = [
    { ...record, sourceId: "active", workspaceId: "live" },
    {
      ...record,
      sourceId: "archived",
      workspaceId: "old",
      reused: true,
      row: 2,
    },
  ];
  const restored = restoreMatterReport({
    ...context,
    headers: ["name"],
    sourceIds: ["active", "archived"],
    workspaceIds: new Set(["live", "old"]),
    activeIds: new Set(["live"]),
    input,
  });
  expect(restored?.held).toEqual(new Set(["archived"]));
  expect(restored?.imported).toEqual(new Map([["active", "live"]]));
});

test("loading a saved profile clears previous row-specific reuse and skip choices", () => {
  const mapping = { name: 0, reference: -1, client: -1 };
  const source = {
    mapping,
    sourceIds: ["first", "other", "last"],
    rows: [["One"], ["One"], ["One"]],
    contacts: [],
    existing: [],
  };
  const target =
    previewMatters(source).at(1)?.match ??
    expect.unreachable("Expected an incoming matter");
  const choices = new Map<string, MatterChoice>([
    ["other", { kind: "reuse", target }],
    ["last", { kind: "skip" }],
  ]);
  const edited = { ...source, choices };
  expect(previewMatters(edited).map((row) => row.status)).toEqual([
    "ready",
    "reusing",
    "excluded",
  ]);
  const headers = ["name"];
  const profile = profileReview({ version: 1, headers, mapping }, headers);
  expect(
    previewMatters({ ...edited, ...profile }).map((row) => row.status),
  ).toEqual(["ready", "duplicate", "duplicate"]);
});
