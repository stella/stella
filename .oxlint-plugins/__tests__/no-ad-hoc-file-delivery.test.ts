import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (
  lines: readonly string[],
  sourcePath = "apps/api/src/mcp/document-tools.ts",
) =>
  await lintSingleRule("no-ad-hoc-file-delivery", [...lines, ""].join("\n"), {
    sourcePath,
  });

describe.serial("no-ad-hoc-file-delivery", () => {
  test("reports download fields built by hand", async () => {
    expect(
      await lint([
        'export const a = { downloadUrl: "https://example.test/a" };',
        'export const b = { download_url: "https://example.test/b" };',
        'export const c = { ["downloadUrl"]: "https://example.test/c" };',
        "export type D = { downloadUrl: string };",
        "export interface E { download_url: string }",
      ]),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  test("reports download fields passed to calls other than the owner", async () => {
    expect(
      await lint([
        "declare const respond: (body: unknown) => unknown;",
        'export const a = respond({ downloadUrl: "https://example.test/a" });',
        "declare const files: { deliverFile: (input: unknown) => unknown };",
        'export const b = files.deliverFile({ downloadUrl: "https://example.test/b" });',
      ]),
    ).toEqual([2, 4]);
  });

  test("accepts the shared owner calls and reads of an existing delivery", async () => {
    expect(
      await lint([
        "declare const deliverFile: (input: unknown) => unknown;",
        "declare const describeFileDelivery: (input: unknown) => unknown;",
        'export const a = deliverFile({ downloadUrl: "https://example.test/a" });',
        'export const b = describeFileDelivery({ download_url: "https://example.test/b" });',
        'import type { FileDelivery } from "@/api/lib/file-delivery/delivery";',
        "declare const delivery: FileDelivery;",
        "export const { downloadUrl } = delivery;",
        "export const url = delivery.downloadUrl;",
        'export const unrelated = { url: "https://example.test/c" };',
      ]),
    ).toEqual([]);
  });

  test("leaves the owner module, tests, generated files, host inputs and upstream records alone", async () => {
    const source = [
      'export const a = { downloadUrl: "https://example.test/a" };',
    ];
    const results = await Promise.all(
      [
        "apps/api/src/lib/file-delivery/delivery.ts",
        "apps/api/src/mcp/document-tools.test.ts",
        "apps/api/src/mcp/registry.gen.ts",
        "apps/api/src/mcp/document-file-upload.ts",
        "apps/api/src/handlers/case-law/ingestion/adapters/courtlistener/plan.ts",
        "apps/api/src/handlers/entities/open-desktop-edit-session.ts",
        "apps/api/src/handlers/entities/checkpoint-folio-collab-room.ts",
      ].map(async (sourcePath) => await lint(source, sourcePath)),
    );
    expect(results).toEqual(results.map(() => []));
  });
});
