/**
 * Document processing reaches stored files only within one workspace.
 *
 * The scoped readers make the scope a required argument, so a run cannot
 * forget it. What types cannot say is that a module must not import the
 * unscoped helpers at all, which is what this walks the import graph for.
 * A gateway module holds both kinds; only the names listed for it may be
 * imported from the worker's side.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync, Visitor } from "oxc-parser";

import { repoRelativePath } from "@stll/portable-path";

import { valueImportClosure } from "../.oxlint-plugins/case-law-replay-imports.ts";
import { guardEnforcesLine } from "./guard-rollouts";
import { sourceLineNumber } from "./source-line-number.ts";

const GUARD = "document-worker-storage-boundary";
const ROOT = path.resolve(import.meta.dir, "..");
const API = "apps/api/src/";

const ENTRYPOINTS = [
  "scripts/document-processing-worker.ts",
  // Started as processes, so no import leads to them.
  "lib/files/pdf-worker.ts",
  "lib/ocr-local/ocr-local-worker.ts",
  "lib/search/extraction-worker.ts",
].map((file) => API + file);

const GATEWAYS: Readonly<Record<string, readonly string[]>> = {
  "lib/s3.ts": [],
  "lib/s3-presign.ts": [
    "S3ObjectMissingError",
    "S3ObjectRefusedError",
    "S3ObjectTooLargeError",
    "readTenantS3ArrayBuffer",
    "writeTenantS3Object",
  ],
  "lib/file-scan/stored-file.ts": ["readTenantStoredFile"],
  "lib/files/mailbox-stream-text.ts": ["readTenantMailboxText"],
  "lib/files/organization-file-usage.ts": ["writeTenantOrganizationFile"],
  "lib/files/reserved-object-evidence.ts": [],
  "lib/files/delete-organization-file.ts": [],
  // Database rows only: the objects themselves are removed by the API.
  "lib/buffer-intent-reconciliation.ts": [
    "lockObjectCleanupIntentsForWriter",
    "lockOrganizationObjectIntentsForWriter",
    "reserveObjectCleanupIntent",
    "retirePublishedObjectCleanupIntentsInTransaction",
  ],
};

/** A module that talks to the store itself is a gateway, or a violation. */
const STORE_CLIENTS: Readonly<Record<string, readonly string[]>> = {
  "@aws-sdk/client-s3": ["*"],
  bun: ["S3Client", "s3"],
};

type ImportedName = { line: number; name: string; specifier: string };

const ANY_NAME = "*";

const importedNames = (file: string, source: string): ImportedName[] => {
  const names: ImportedName[] = [];
  const record = (start: number, specifier: string, name: string) => {
    names.push({
      line: sourceLineNumber(source, start),
      name,
      specifier,
    });
  };
  const { program } = parseSync(file, source, {
    range: true,
    sourceType: "module",
  });
  new Visitor({
    ExportAllDeclaration(node) {
      if (node.exportKind !== "type") {
        record(node.start, node.source.value, ANY_NAME);
      }
    },
    ExportNamedDeclaration(node) {
      if (node.source === null || node.exportKind === "type") {
        return;
      }
      for (const { exportKind, local, start } of node.specifiers) {
        if (exportKind !== "type") {
          record(
            start,
            node.source.value,
            local.type === "Literal" ? local.value : local.name,
          );
        }
      }
    },
    ImportDeclaration(node) {
      if (node.importKind === "type") {
        return;
      }
      for (const specifier of node.specifiers) {
        if (specifier.type !== "ImportSpecifier") {
          record(specifier.start, node.source.value, ANY_NAME);
          continue;
        }
        if (specifier.importKind !== "type") {
          const { imported } = specifier;
          record(
            specifier.start,
            node.source.value,
            imported.type === "Literal" ? imported.value : imported.name,
          );
        }
      }
    },
    // The whole module, whatever the caller then takes from it.
    ImportExpression(node) {
      if (
        node.source.type === "Literal" &&
        typeof node.source.value === "string"
      ) {
        record(node.start, node.source.value, ANY_NAME);
      }
    },
    CallExpression(node) {
      const [target] = node.arguments;
      if (
        node.callee.type === "Identifier" &&
        node.callee.name === "require" &&
        target?.type === "Literal" &&
        typeof target.value === "string"
      ) {
        record(node.start, target.value, ANY_NAME);
      }
    },
    MemberExpression(node) {
      if (node.object.type !== "Identifier" || node.object.name !== "Bun") {
        return;
      }
      const { computed, property } = node;
      if (!computed && property.type === "Identifier") {
        record(node.start, "bun", property.name);
      }
      // `Bun["s3"]` names its member; `Bun[name]` names only a variable.
      if (
        computed &&
        property.type === "Literal" &&
        typeof property.value === "string"
      ) {
        record(node.start, "bun", property.value);
      }
    },
  }).visit(program);
  return names;
};

const API_ALIAS = "@/api/";

/** The gateway a specifier names, relative to the API sources, or null. */
const gatewayOf = (file: string, specifier: string): string | null => {
  let target: string;
  if (specifier.startsWith(".")) {
    target = repoRelativePath(
      path.join(ROOT, API),
      path.resolve(ROOT, path.dirname(file), specifier),
    );
  } else if (specifier.startsWith(API_ALIAS)) {
    target = specifier.slice(API_ALIAS.length);
  } else {
    return null;
  }
  const module = `${target.replace(/\.(?:js|ts)$/u, "")}.ts`;
  return Object.hasOwn(GATEWAYS, module) ? module : null;
};

type StorageImport = ImportedName & { allowed: boolean; gateway: string };

const storageImports = (file: string, source: string): StorageImport[] =>
  importedNames(file, source).flatMap((imported) => {
    const client = STORE_CLIENTS[imported.specifier];
    if (client !== undefined) {
      return imported.name === ANY_NAME ||
        client.includes(ANY_NAME) ||
        client.includes(imported.name)
        ? [{ ...imported, allowed: false, gateway: imported.specifier }]
        : [];
    }
    const gateway = gatewayOf(file, imported.specifier);
    return gateway === null
      ? []
      : [
          {
            ...imported,
            allowed:
              GATEWAYS[gateway]?.includes(imported.name) === true ||
              (gateway === "lib/s3-presign.ts" &&
                ((file ===
                  `${API}lib/document-understanding/prepare-source.ts` &&
                  imported.name === "presignAssignedSource") ||
                  (file ===
                    `${API}lib/document-understanding/assigned-source.ts` &&
                    imported.name === "assignedSourceReader"))),
            gateway,
          },
        ];
  });

const gatewayFiles = new Set(Object.keys(GATEWAYS).map((file) => API + file));
const modules = [
  ...valueImportClosure({
    root: ROOT,
    entrypoints: ENTRYPOINTS,
    label: "Document worker",
    leaves: gatewayFiles,
  }),
].filter((file) => !gatewayFiles.has(file));
const found = modules.flatMap((file) =>
  storageImports(file, readFileSync(path.join(ROOT, file), "utf-8")).map(
    (imported) => ({ ...imported, file }),
  ),
);

test("document processing imports no storage helper without a workspace scope", () => {
  const violations = found
    .filter(
      ({ allowed, file, line }) =>
        !allowed && guardEnforcesLine({ guard: GUARD, file, line }),
    )
    .map(
      ({ file, gateway, line, name }) =>
        `${file}:${line} imports ${name} from ${gateway}; the worker may only use the tenant-scoped helpers`,
    );
  expect(violations).toEqual([]);
});

test("every allowed name is still imported", () => {
  const used = new Set(found.map(({ gateway, name }) => `${gateway}#${name}`));
  const stale = Object.entries(GATEWAYS).flatMap(([gateway, names]) =>
    names
      .map((name) => `${gateway}#${name}`)
      .filter((entry) => !used.has(entry)),
  );
  expect(stale).toEqual([]);
});

test.each([
  'import { readStoredFile } from "@/api/lib/file-scan/stored-file";',
  'import { readStoredFile as readTenantStoredFile } from "@/api/lib/file-scan/stored-file";',
  'import { readStoredMailboxText } from "../files/mailbox-stream-text";',
  'import { getS3 } from "@/api/lib/s3.ts";',
  'import * as storage from "@/api/lib/s3-presign";',
  'const { readTenantStoredFile } = await import("@/api/lib/file-scan/stored-file");',
  'export { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";',
  'export * from "@/api/lib/s3-presign";',
  'import { S3Client } from "@aws-sdk/client-s3";',
  'import { S3Client } from "bun";',
  "const store = new Bun.S3Client();",
  'const store = new Bun["S3Client"]();',
  'const bucket = Bun["s3"];',
  'const { getS3 } = require("@/api/lib/s3");',
  'const { readStoredFile } = require("../file-scan/stored-file");',
  'const { S3Client } = require("@aws-sdk/client-s3");',
  'const { s3 } = require("bun");',
])("refuses %s", (source) => {
  expect(
    storageImports(`${API}lib/search/process-extraction.ts`, source).map(
      ({ allowed }) => allowed,
    ),
  ).toEqual([false]);
});

test.each([
  'import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";',
  'import { type S3SigningScope, writeTenantS3Object } from "@/api/lib/s3-presign";',
  'import type { S3ObjectStream } from "@/api/lib/s3";',
  'import { Glob } from "bun";',
  "const member = Bun[s3];",
  'const { LIMITS } = require("@/api/lib/limits");',
])("accepts %s", (source) => {
  expect(
    storageImports(`${API}lib/search/process-extraction.ts`, source).filter(
      ({ allowed }) => !allowed,
    ),
  ).toEqual([]);
});
