// Every writer of a file's `encrypted` attribute takes it from the detector.
//
// The writers below take a `FileEncryption`, which only
// `detect-file-encryption.ts` can make, so a caller cannot hand one a guess.
// This test closes the two ways around that:
//
// - a new call site of a writer must be classified here with the expression it
//   passes, so where each site's value comes from is reviewed, not assumed;
// - file content built outside the minted-content writer (an object literal
//   with the stored file shape) fails, so a new writer cannot write the
//   attribute by hand.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  type Node,
  type ObjectLiteralProperty,
  type ParsedSource,
  parseSource,
  type TSTypeAnnotation,
  walk,
} from "@stll/scripts/src/syntax-tree";

import type { createEntityWithReceipt } from "@/api/lib/entities/create-entity-with-receipt";
import type {
  createEntityFromBuffer,
  createEntityFromBufferOnce,
  createEntityFromBufferWithId,
} from "@/api/lib/entities/create-from-buffer";
import type { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { writeFileVersion } from "@/api/lib/entity-versions/write-file-version";
import type { FileEncryption } from "@/api/lib/files/detect-file-encryption";
import type { fileContentWithMintedObject } from "@/api/lib/files/file-object-ids";

const API_ROOT = path.resolve(import.meta.dir, "../../..");
const DETECTOR_MODULE = "@/api/lib/files/detect-file-encryption";

/** The functions that write file content; each takes `encryption`. */
const WRITERS = new Set([
  "fileContentWithMintedObject",
  "writeFileVersion",
  "createEntityFromBuffer",
  "createEntityFromBufferOnce",
  "createEntityFromBufferWithId",
  "createEntityWithReceipt",
  "createEntityVersionFromBuffer",
]);

/**
 * Every call site of a writer (`file:writer:ordinal`, the writer named as the
 * site calls it) and the expression it passes as `encryption`. A detector
 * call states its basis; a name is a value detected or threaded through in
 * the same module, which the module-import check below backs.
 */
const EXPECTED_SITES: Record<string, string> = {
  "src/handlers/chat/browser-downloads/file-download.ts:create:0": "encryption",
  "src/handlers/chat/file-documents/save-to-matter.ts:createEntity:0":
    "encryption",
  "src/handlers/chat/tools/auto-apply-suggest-changes-tools.ts:createVersion:0":
    "serverBuiltFileEncryption()",
  "src/handlers/chat/tools/create-workspace-document-tools.ts:createEntity:0":
    "serverBuiltFileEncryption()",
  "src/handlers/dictation/desktop-transcript.ts:createEntity:0":
    "serverBuiltFileEncryption()",
  "src/handlers/documents/compare.ts:createEntityVersionFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/handlers/entities/bilingual/create.ts:createEntityFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/handlers/entities/copy-utils.ts:fileContentWithMintedObject:0":
    "storedFileEncryption(field.content)",
  "src/handlers/entities/create-blank-document-service.ts:createEntityWithReceipt:0":
    "serverBuiltFileEncryption()",
  "src/handlers/entities/finalize-desktop-edit-session.ts:fileContentWithMintedObject:0":
    "encryption",
  "src/handlers/entities/from-legal-source/create.ts:createEntityFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/lib/entity-versions/publish-folio-collab-checkpoint.ts:writeFileVersion:0":
    "PUBLISHED_FILE_ENCRYPTION",
  "src/handlers/entities/upload.ts:fileContentWithMintedObject:0": "encryption",
  "src/handlers/entities/versions/upload.ts:createEntityVersionFromBuffer:0":
    "encryption",
  "src/handlers/files/part-save.ts:createEntityFromBuffer:0": "encryption",
  "src/handlers/files/update-document-properties.ts:createEntityVersionFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/handlers/sharepoint/conflicts/resolve.ts:createEntityFromBuffer:0":
    "storedFileEncryption(local.content)",
  "src/handlers/sharepoint/store-drive-item.ts:createEntityFromBuffer:0":
    "encryption",
  "src/handlers/sharepoint/store-drive-item.ts:createEntityVersionFromBuffer:0":
    "encryption",
  "src/handlers/lists/sample-case/create.ts:createDocument:0":
    "serverBuiltFileEncryption()",
  "src/handlers/reports/report-export-queue.ts:createEntityFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/handlers/templates/fills/create.ts:createEntityWithReceipt:0":
    "serverBuiltFileEncryption()",
  "src/handlers/uploads/entity-version.ts:writeFileVersion:0": "encryption",
  "src/lib/bilingual/run-queue.ts:createEntityVersionFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/lib/document-translation/run-queue.ts:createEntityFromBuffer:0":
    "encryption",
  "src/lib/email/inbound/persistence.ts:createDocument:0": "encryption",
  "src/lib/entities/create-from-buffer.ts:fileContentWithMintedObject:0":
    "encryption",
  "src/lib/entities/create-entity-with-receipt.ts:createEntityFromBuffer:0":
    "encryption",
  "src/lib/entity-versions/create-entity-version-from-buffer.ts:writeFileVersion:0":
    "encryption",
  "src/lib/entity-versions/write-file-version.ts:fileContentWithMintedObject:0":
    "encryption",
  "src/lib/files/pdf-signing/finalize.ts:createEntityVersionFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/lib/recording-transcription/run-queue.ts:createEntityFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/lib/review-organization/seed.ts:createEntityFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/lib/uploads/entity-create.ts:fileContentWithMintedObject:0":
    "encryption",
  "src/mcp/document-tools.ts:createEntityFromBufferOnce:0":
    "delivered.encryption",
  "src/mcp/document-tools.ts:createEntityVersionFromBuffer:0":
    "delivered.encryption",
  "src/mcp/reformat-into-template-tool.ts:createEntityFromBuffer:0":
    "serverBuiltFileEncryption()",
  "src/mcp/template-tools.ts:persistFilledTemplateDocument:0":
    "serverBuiltFileEncryption()",
  "src/mcp/template-tools.ts:persistFilledTemplateVersion:0":
    "serverBuiltFileEncryption()",
};

/**
 * Writers that take `encryption` from their own caller and pass it on. Every
 * other module whose site passes a name must import the detector itself.
 */
const PASS_THROUGH_WRITERS = new Set([
  "src/lib/entities/create-entity-with-receipt.ts",
  "src/lib/entities/create-from-buffer.ts",
  "src/lib/entity-versions/create-entity-version-from-buffer.ts",
  "src/lib/entity-versions/write-file-version.ts",
]);

const sourceFiles = (): string[] =>
  [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: API_ROOT })]
    .filter(
      (file) =>
        !file.endsWith(".test.ts") &&
        !file.endsWith(".d.ts") &&
        !file.startsWith("src/tests/") &&
        !file.includes("/__tests__/") &&
        !file.includes("/generated/"),
    )
    .toSorted();

const parse = (file: string): ParsedSource =>
  parseSource(file, readFileSync(path.join(API_ROOT, file), "utf-8"));

const typeQueryName = (
  annotation: TSTypeAnnotation | null | undefined,
): string | null =>
  annotation?.typeAnnotation.type === "TSTypeQuery" &&
  annotation.typeAnnotation.exprName.type === "Identifier"
    ? annotation.typeAnnotation.exprName.name
    : null;

const keyName = (key: Node, computed: boolean): string | null =>
  !computed && key.type === "Identifier" ? key.name : null;

/** Names under which a module holds a writer: injected, defaulted, re-exported. */
const writerAliases = (source: ParsedSource): Map<string, boolean> => {
  const aliases = new Map<string, boolean>();
  walk(source.program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    let alias: string | null = null;
    let target: string | null = null;
    let exported = false;
    if (node.type === "VariableDeclarator") {
      alias = node.id.type === "Identifier" ? node.id.name : null;
      target =
        node.id.type === "Identifier"
          ? typeQueryName(node.id.typeAnnotation)
          : null;
      // A writer bound as it is (`= writer`) or behind a fallback
      // (`= deps.write ?? writer`).
      if (target === null && node.init) {
        target =
          calleeNames(node.init).find((name) => WRITERS.has(name)) ?? null;
      }
      exported = ancestors.at(-2)?.type === "ExportNamedDeclaration";
    } else if (
      // A typed parameter; declarators are read above.
      node.type === "Identifier" &&
      node.typeAnnotation &&
      parent?.type !== "VariableDeclarator"
    ) {
      alias = node.name;
      target = typeQueryName(node.typeAnnotation);
    } else if (
      node.type === "TSPropertySignature" ||
      node.type === "PropertyDefinition" ||
      node.type === "TSAbstractPropertyDefinition"
    ) {
      alias = keyName(node.key, node.computed);
      target = typeQueryName(node.typeAnnotation);
    } else if (
      // A destructuring default (`{ write = writeFileVersion }`).
      node.type === "AssignmentPattern" &&
      (parent?.type === "ArrayPattern" ||
        (parent?.type === "Property" &&
          ancestors.at(-2)?.type === "ObjectPattern")) &&
      node.right.type === "Identifier"
    ) {
      alias = node.left.type === "Identifier" ? node.left.name : null;
      target = node.right.name;
    }
    if (alias !== null && target !== null && WRITERS.has(target)) {
      aliases.set(alias, exported);
    }
  });
  return aliases;
};

/** The writer names a callee can stand for (`a ?? b`, `(x)`, `deps.w`). */
const calleeNames = (callee: Node): string[] => {
  if (
    callee.type === "ParenthesizedExpression" ||
    callee.type === "ChainExpression"
  ) {
    return calleeNames(callee.expression);
  }
  if (callee.type === "LogicalExpression" && callee.operator === "??") {
    return [...calleeNames(callee.left), ...calleeNames(callee.right)];
  }
  if (callee.type === "Identifier") {
    return [callee.name];
  }
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier"
  ) {
    return [callee.property.name];
  }
  return [];
};

type WriterSite = { key: string; encryption: string | null };

/** A call that is a writer's site if one of `callees` names a writer. */
type CandidateCall = { callees: string[]; encryption: string | null };

type ModuleCalls = {
  aliases: ReadonlySet<string>;
  calls: CandidateCall[];
  file: string;
};

/**
 * Each module is read once and its tree dropped: what an exported alias names
 * is known only after the last one, so the calls wait for it, not the trees.
 */
const collect = () => {
  const exportedAliases = new Set<string>();
  const modules: ModuleCalls[] = [];
  const handBuiltContent: string[] = [];
  const importsDetector = new Set<string>();
  for (const file of sourceFiles()) {
    const source = parse(file);
    const aliases = writerAliases(source);
    for (const [alias, exported] of aliases) {
      if (exported) {
        exportedAliases.add(alias);
      }
    }
    const calls: CandidateCall[] = [];
    walk(source.program, (node, ancestors) => {
      if (
        node.type === "ImportDeclaration" &&
        node.source.value === DETECTOR_MODULE
      ) {
        importsDetector.add(file);
      }
      if (node.type === "CallExpression") {
        const callees = calleeNames(node.callee);
        const input = node.arguments.at(0);
        if (callees.length === 0 || input === undefined) {
          return;
        }
        const property =
          input.type === "ObjectExpression"
            ? input.properties.find(
                // An `encryption()` method or accessor is a Property too;
                // the checks below record it as no encryption value.
                (element): element is ObjectLiteralProperty =>
                  element.type === "Property" &&
                  keyName(element.key, element.computed) === "encryption",
              )
            : undefined;
        let encryption: string | null = null;
        if (
          property !== undefined &&
          !property.method &&
          property.kind === "init"
        ) {
          encryption = property.shorthand
            ? "encryption"
            : source.sourceText.slice(property.value.start, property.value.end);
        }
        calls.push({ callees, encryption });
      }
      // The stored file shape written by hand: it must be the minted-content
      // writer's own input.
      if (node.type === "ObjectExpression") {
        const keys = new Set(
          node.properties.flatMap((element) => {
            const name =
              element.type === "Property"
                ? keyName(element.key, element.computed)
                : null;
            return name === null ? [] : [name];
          }),
        );
        const isFileType = node.properties.some(
          (element) =>
            element.type === "Property" &&
            !element.shorthand &&
            !element.method &&
            element.kind === "init" &&
            keyName(element.key, element.computed) === "type" &&
            element.value.type === "Literal" &&
            element.value.value === "file",
        );
        const parent = ancestors.at(-1);
        const isMintedInput =
          parent?.type === "CallExpression" &&
          calleeNames(parent.callee).includes("fileContentWithMintedObject");
        if (
          isFileType &&
          keys.has("sha256Hex") &&
          keys.has("fileName") &&
          !isMintedInput
        ) {
          handBuiltContent.push(`${file}:${source.locate(node.start).line}`);
        }
      }
    });
    modules.push({ aliases: new Set(aliases.keys()), calls, file });
  }

  const sites = modules.flatMap(({ aliases, calls, file }) => {
    const ordinals = new Map<string, number>();
    return calls.flatMap(({ callees, encryption }): WriterSite[] => {
      const writer = callees.find(
        (name) =>
          WRITERS.has(name) || exportedAliases.has(name) || aliases.has(name),
      );
      if (writer === undefined) {
        return [];
      }
      const ordinal = ordinals.get(writer) ?? 0;
      ordinals.set(writer, ordinal + 1);
      return [{ key: `${file}:${writer}:${ordinal}`, encryption }];
    });
  });
  return { handBuiltContent, importsDetector, sites };
};

const { handBuiltContent, importsDetector, sites } = collect();

describe("file encryption writers", () => {
  test("every writer call site is classified with the value it passes", () => {
    expect(
      Object.fromEntries(sites.map(({ encryption, key }) => [key, encryption])),
    ).toEqual(EXPECTED_SITES);
  });

  test("a site passing a name detects it in its own module or threads its caller's", () => {
    const unbacked = sites.flatMap(({ encryption, key }) => {
      const file = key.slice(0, key.indexOf(":"));
      const fromDetectorCall = encryption?.endsWith(")") === true;
      return fromDetectorCall ||
        importsDetector.has(file) ||
        PASS_THROUGH_WRITERS.has(file)
        ? []
        : [key];
    });
    expect(unbacked).toEqual([]);
  });

  test("no module builds stored file content outside the minted-content writer", () => {
    expect(handBuiltContent).toEqual([]);
  });

  test("the enumeration still sees the writers it guards", () => {
    // A parser or path change that found nothing would pass the checks above.
    expect(sites.length).toBeGreaterThanOrEqual(
      Object.keys(EXPECTED_SITES).length,
    );
    expect(sites.map(({ key }) => key.split(":")[1])).toContain(
      "writeFileVersion",
    );
  });
});

// Each writer's input requires a detector-made value; `encryption?:` or a
// boolean would make one of these `false` and fail typecheck.
type InputOf<Writer> = Writer extends (input: infer Input) => unknown
  ? Input
  : never;
type RequiresEncryption<Input> = Input extends { encryption: FileEncryption }
  ? Record<string, never> extends Pick<Input, "encryption">
    ? false
    : true
  : false;
const writerInputsRequireEncryption: {
  createEntityFromBuffer: RequiresEncryption<
    InputOf<typeof createEntityFromBuffer>
  >;
  createEntityFromBufferOnce: RequiresEncryption<
    InputOf<typeof createEntityFromBufferOnce>
  >;
  createEntityFromBufferWithId: RequiresEncryption<
    InputOf<typeof createEntityFromBufferWithId>
  >;
  createEntityWithReceipt: RequiresEncryption<
    InputOf<typeof createEntityWithReceipt>
  >;
  createEntityVersionFromBuffer: RequiresEncryption<
    InputOf<typeof createEntityVersionFromBuffer>
  >;
  fileContentWithMintedObject: RequiresEncryption<
    InputOf<typeof fileContentWithMintedObject>
  >;
  writeFileVersion: RequiresEncryption<InputOf<typeof writeFileVersion>>;
} = {
  createEntityFromBuffer: true,
  createEntityFromBufferOnce: true,
  createEntityFromBufferWithId: true,
  createEntityWithReceipt: true,
  createEntityVersionFromBuffer: true,
  fileContentWithMintedObject: true,
  writeFileVersion: true,
};

test("the writer table names every typed writer", () => {
  expect(Object.keys(writerInputsRequireEncryption).toSorted()).toEqual(
    [...WRITERS].toSorted(),
  );
});
