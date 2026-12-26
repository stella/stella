import { Result } from "better-result";
import { expect, test } from "bun:test";

import { previewMatters, runMatterImport } from "./matter-import.logic";
import { prepareMatterSource, readMatterSource } from "./matter-source";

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
