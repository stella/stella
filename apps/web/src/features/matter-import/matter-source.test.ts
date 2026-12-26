import { Result } from "better-result";
import { expect, test } from "bun:test";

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
