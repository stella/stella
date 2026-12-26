import { describe, expect, test } from "bun:test";

import {
  linkedDestinationsReady,
  previewMatters,
  runMatterImport,
  suggestMatterMapping,
} from "./matter-import.logic";

const base = {
  mapping: { name: 0, reference: 1, client: 2 },
  existing: [{ name: "Appeal", reference: "AB/1", clientId: "client-a" }],
  contacts: [
    { displayName: "Éva", id: "client-a" },
    { displayName: "Sam", id: "client-b" },
    { displayName: "sam", id: "client-c" },
  ],
};

describe("matter import", () => {
  test("prefers specific headings, supports international exports and leaves unknown columns unmapped", () => {
    for (const headers of [
      ["Client Name", "Case_Number", "Matter name"],
      ["Klient", "Sp. zn.", "Název věci"],
      ["Mandant", "Aktenzeichen", "Aktenname"],
      ["Cliente", "Número de expediente", "Asunto"],
      ["Client", "Numéro de dossier", "Nom du dossier"],
      ["Cliente", "Numero pratica", "Nome pratica"],
      ["Klient", "Sygnatura akt", "Nazwa sprawy"],
    ]) {
      expect(suggestMatterMapping(["Name", ...headers])).toEqual({
        client: 1,
        reference: 2,
        name: 3,
      });
    }
    expect(suggestMatterMapping(["Custom", "Notes"])).toEqual({
      client: -1,
      reference: -1,
      name: -1,
    });
  });

  test("a missing or conflicting mapping cannot create any matters", () => {
    for (const name of [-1, 1, 2]) {
      expect(
        previewMatters({
          ...base,
          mapping: { ...base.mapping, name },
          rows: [["Matter", "REF", "Éva"]],
        }),
      ).toEqual([]);
    }
  });

  test("matches only unique contacts and detects duplicates across existing and incoming rows", () => {
    const preview = previewMatters({
      ...base,
      rows: [
        ["Appeal", "", " éva "],
        ["New", "ab/1"],
        ["Appeal"],
        [" appeal  "],
        ["Other", "", "Sam"],
        ["Other", "", "Missing"],
        ["Other", "123", "ÉVA"],
        ["Another", " 123 "],
        ["Other"],
        [" ", "xx"],
        ["Long", "x".repeat(65)],
        ["   "],
      ],
    });
    expect(preview.map((row) => row.status)).toEqual([
      "duplicate",
      "duplicate",
      "ready",
      "duplicate",
      "ambiguousClient",
      "unknownClient",
      "ready",
      "duplicate",
      "ready",
      "invalidName",
      "longReference",
    ]);
  });

  test("creates only ready rows, preserving source keys and continuing after a failed write", async () => {
    const preview = previewMatters({
      ...base,
      rows: [[" "], ["First"], ["First"], ["Second", "007", "Éva"]],
      sourceIds: ["blank", "a", "b", "c"],
    });
    const writes: unknown[] = [];
    const progress: number[] = [];
    const results = await runMatterImport({
      preview,
      create: async (input) => {
        writes.push(input);
        return input.name === "First"
          ? await Promise.reject(new TypeError("Refused creation"))
          : { id: "new-id" };
      },
      classifyFailure: () => "failed",
      onProgress: (n) => {
        progress.push(n);
      },
    });
    expect(writes).toEqual([
      { name: "Second", reference: "007", clientId: "client-a" },
      { name: "First" },
    ]);
    expect(progress).toEqual([1, 2]);
    expect(results.map((row) => row.status)).toEqual([
      "failed",
      "duplicate",
      "created",
    ]);
    expect(results.at(-1)).toMatchObject({
      sourceId: "c",
      workspaceId: "new-id",
      row: 5,
    });
  });

  test("cancelling during a write prevents the next create", async () => {
    const controller = new AbortController();
    const results = await runMatterImport({
      preview: previewMatters({ ...base, rows: [["One"], ["Two"]] }),
      signal: controller.signal,
      create: async ({ name }) => {
        controller.abort();
        return { id: name };
      },
      onProgress: (n) => expect(n).toBe(1),
    });
    expect(results.map((row) => row.status)).toEqual(["created", "pending"]);
  });
});

test("references distinguish same-name matters after a server rename, and the capacity bound applies once", () => {
  const rows = [
    ["Appeal", "A", "Éva"],
    ["Appeal", "B", "Éva"],
    ["Other", "a"],
    ["Third"],
  ];
  const preview = previewMatters({ ...base, rows, capacity: 2 });
  expect(preview.map((record) => record.status)).toEqual([
    "ready",
    "ready",
    "duplicate",
    "capacity",
  ]);
  const existing = [
    ...base.existing,
    { name: "Appeal (2)", reference: "A", clientId: "client-a" },
  ];
  expect(
    previewMatters({ ...base, existing, rows }).map((record) => record.status),
  ).toEqual(["duplicate", "ready", "duplicate", "ready"]);
});

test("unconfirmed and terminal failures stop before issuing further writes and retain every source key", async () => {
  const verify = async (issue: "stop" | "unconfirmed") => {
    const results = await runMatterImport({
      preview: previewMatters({ ...base, rows: [["One"], ["Two"]] }),
      create: async () =>
        await Promise.reject(new TypeError("Connection closed")),
      classifyFailure: () => issue,
      onProgress: (n) => expect(n).toBe(1),
    });
    expect(results.map((record) => record.status)).toEqual([
      issue === "stop" ? "failed" : "unconfirmed",
      "pending",
    ]);
  };
  await verify("stop");
  await verify("unconfirmed");
});

test("a later explicit reference takes precedence over an unnumbered row with the same title", () => {
  expect(
    previewMatters({ ...base, rows: [["One"], ["One", "9"]] }).map(
      (record) => record.status,
    ),
  ).toEqual(["duplicate", "ready"]);
});

test("every ZIP destination must be ready or already confirmed, including recovered runs", () => {
  const rows = [["One"], ["Unknown", "", "missing"], ["One"]];
  const sourceIds = ["one", "two", "three"];
  const options = { ...base, rows, sourceIds };
  const preview = previewMatters(options);
  const links = [{ matterId: "one" }];
  expect(linkedDestinationsReady(preview, links)).toBe(true);
  for (const matterId of ["two", "three", "absent"]) {
    expect(linkedDestinationsReady(preview, [...links, { matterId }])).toBe(
      false,
    );
  }
  const recovered = previewMatters({
    ...options,
    imported: new Map([["one", "created-id"]]),
    held: new Set(["two"]),
  });
  expect(linkedDestinationsReady(recovered, links)).toBe(true);
  expect(
    linkedDestinationsReady(recovered, [...links, { matterId: "two" }]),
  ).toBe(false);
  expect(
    linkedDestinationsReady(previewMatters({ ...options, capacity: 0 }), links),
  ).toBe(false);
});

test("a refused destination after confirmation prevents a linked handoff", async () => {
  const preview = previewMatters({
    ...base,
    rows: [["One"], ["Two"]],
    sourceIds: ["first", "second"],
  });
  const result = await runMatterImport({
    preview,
    create: async ({ name }) =>
      name === "One"
        ? { id: "workspace" }
        : await Promise.reject(new TypeError("Refused")),
    classifyFailure: () => "stop",
    onProgress: () => {},
  });
  expect(
    linkedDestinationsReady(result, [
      { matterId: "first" },
      { matterId: "second" },
    ]),
  ).toBe(false);
  expect(linkedDestinationsReady(result, [{ matterId: "first" }])).toBe(true);
});
