import { Result } from "better-result";
import { expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import { planLinkedRecords } from "./linked-records";
import { previewMatters, runMatterImport } from "./matter-import.logic";
import {
  loadProfile,
  matterReport,
  prepareMatterSource,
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
    return expect.unreachable("Package report must restore its linked records");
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
