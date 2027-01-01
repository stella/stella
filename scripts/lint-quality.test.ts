import type { Fix } from "@oxlint/plugins";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { fileChanges, measurePlugin, qualityReport } from "./lint-quality";
import { observedEdits } from "./lint-quality-plugin";

const plugin = "no-text-encoder-byte-length";
const rule = `${plugin}/${plugin}`;

test("profile separates offered fixes, refused fixes, suppression churn and reviewer feedback", async () => {
  const dir = mkdtempSync("scripts/.lint-quality-");
  const file = path.join(dir, "sample.ts");
  const disable = `// oxlint-disable-next-line ${rule} -- fixture`;
  const head = [
    'const prefix="č😀"; const a = new TextEncoder().encode("a").byteLength;',
    "export const b = (s?:string) => new TextEncoder().encode(s).byteLength;",
    disable,
    'const c = new TextEncoder().encode("c").byteLength;',
    'const d = new TextEncoder().encode("d").byteLength;',
  ].join("\n");
  try {
    writeFileSync(file, head);
    const measured = await measurePlugin(plugin, [file]);
    expect(readFileSync(file, "utf-8")).toBe(head);
    const changes = new Map([
      [
        file,
        fileChanges(file, {
          base: `${disable}\nold();`,
          head,
          patch: "@@ -1,2 +1,4 @@",
        }),
      ],
    ]);
    const row = qualityReport({ measured, changes }).at(0);
    expect(row).toMatchObject({
      id: rule,
      files: 1,
      changedLines: 4,
      diagnosticsPerThousandLines: 500,
      suppressions: { introduced: 1, removed: 1 },
      beforeSuppression: {
        reports: 4,
        offers: 3,
        refusals: 1,
        offerRate: 0.75,
      },
      reviewed: { acceptanceRate: null },
    });
    expect(row?.visitorMs).toBeGreaterThanOrEqual(0);
    const key =
      row?.findings.find((f) => f.key.includes("sample.ts:1:"))?.key ??
      "missing";
    const reviewed = qualityReport({
      measured,
      changes,
      reviews: [{ key, outcome: "actionable", fix: "accepted" }],
    });
    expect(reviewed.at(0)?.reviewed).toMatchObject({
      actionable: 1,
      accepted: 1,
      acceptanceRate: 1,
    });
    expect(() =>
      qualityReport({
        measured,
        changes,
        reviews: [{ key: "stale", outcome: "uncertain" }],
      }),
    ).toThrow("Review keys must match");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("deletion-only reports have no invented timing or density", async () => {
  const file = "removed.ts";
  const changes = new Map([
    [
      file,
      fileChanges(file, {
        base: `// oxlint-disable-next-line ${rule} -- fixture\nold();`,
        head: "",
        patch: "@@ -1,2 +0,0 @@",
      }),
    ],
  ]);
  const measured = await measurePlugin(plugin, []);
  expect(qualityReport({ measured, changes }).at(0)).toMatchObject({
    visitorMs: null,
    diagnosticsPerThousandLines: null,
    suppressions: { introduced: 0, removed: 1 },
  });
});

test("the CLI includes untracked lines and keeps literal pathspecs", () => {
  const dir = mkdtempSync("scripts/.lint-quality-");
  const file = path.join(dir, "sample[1].ts");
  try {
    const source = 'const size = new TextEncoder().encode("č").byteLength;\n';
    writeFileSync(file, source);
    const reviews = path.join(dir, "reviews.json");
    writeFileSync(reviews, "[]");
    const result = Bun.spawnSync(
      [
        process.execPath,
        "scripts/lint-quality.ts",
        "--reviews",
        reviews,
        plugin,
        file,
      ],
      {
        env: {
          ...process.env,
          RATCHET_BASE_REF: "HEAD",
        },
      },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      rows: [
        {
          id: rule,
          changedLines: 1,
          diagnosticsPerThousandLines: 1000,
          findings: [{ offered: true, outcome: "unreviewed" }],
        },
      ],
    });
    expect(readFileSync(file, "utf-8")).toBe(source);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an offered repair needs an actual edit and preserves one-shot fix iterators", () => {
  const edit = { range: [0, 1], text: "x" } satisfies Fix;
  for (const refusal of [undefined, null, [], [null, undefined]]) {
    expect(observedEdits(refusal)).toEqual({ edits: refusal, offered: false });
  }
  expect(observedEdits(edit)).toEqual({ edits: edit, offered: true });
  const list = [null, edit];
  expect(observedEdits(list.values())).toEqual({ edits: list, offered: true });
});
test("offers stay aligned after accented and astral text on the same line", async () => {
  const dir = mkdtempSync("scripts/.lint-quality-");
  const file = path.join(dir, "columns.ts");
  try {
    const head = ["ascii", "č", "😀"]
      .map((prefix) => `new TextEncoder().encode("${prefix}").byteLength;`)
      .join(" ");
    writeFileSync(file, head);
    const measured = await measurePlugin(plugin, [file]);
    const changes = new Map([
      [file, fileChanges(file, { base: "", head, patch: "@@ -0,0 +1 @@" })],
    ]);
    const row = qualityReport({ measured, changes }).at(0);
    expect(row?.findings.map((f) => f.offered)).toEqual([true, true, true]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
