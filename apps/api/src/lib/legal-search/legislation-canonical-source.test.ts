import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import nodePath from "node:path";

import { CORPUS_STORAGE_MODES } from "@/api/lib/corpus-storage-mode";
import {
  canonicalLegislationAstSource,
  canonicalLegislationTextSource,
} from "@/api/lib/legal-search/legislation-canonical-source";

const API_SRC = nodePath.resolve(import.meta.dir, "../..");
const STORED_KEY = "legislation/cze/2012/89/payload.zst";

describe("canonical legislation payload source", () => {
  test.each(CORPUS_STORAGE_MODES)(
    "object storage serves a keyed payload exactly when storage is on (%s)",
    (mode) => {
      const expectedKeyed =
        mode === "off"
          ? ({ type: "database" } as const)
          : ({ type: "object_storage", key: STORED_KEY } as const);

      expect(
        canonicalLegislationAstSource({ astS3Key: STORED_KEY }, mode),
      ).toEqual(expectedKeyed);
      expect(
        canonicalLegislationTextSource({ textS3Key: STORED_KEY }, mode),
      ).toEqual(expectedKeyed);
      expect(canonicalLegislationAstSource({ astS3Key: null }, mode)).toEqual({
        type: "database",
      });
      expect(canonicalLegislationTextSource({ textS3Key: null }, mode)).toEqual(
        { type: "database" },
      );
    },
  );
});

/**
 * AST column reads belong to the version reader and the projection material
 * reader. Ingestion writes the pointer while planning the object write, and
 * the storage backfill copies a document's inline AST to object storage. The
 * check before a corpus object is deleted compares the pointer with the
 * object's address and reads no document.
 */
const LEGISLATION_AST_COLUMN_OWNERS = [
  "handlers/legislation/ingestion.ts",
  "lib/legal-search/case-law-corpus-upload-intents.ts",
  "lib/legal-search/corpus-index-projection-materials.ts",
  "lib/legal-search/legislation-corpus-storage-backfill.ts",
  "lib/legal-search/legislation-version-blocks.ts",
] as const;

const LEGISLATION_AST_COLUMN_READ =
  /legislationDocuments\.(?:astS3Key|documentAst)\b|query\.legislationDocuments\b[\s\S]*\b(?:astS3Key|documentAst)\s*:\s*true/u;

test("only the owners read a legislation version's AST columns", async () => {
  const readers: string[] = [];
  for await (const file of new Glob("**/*.{ts,tsx}").scan(API_SRC)) {
    if (/\.test\.tsx?$/u.test(file)) {
      continue;
    }
    const source = await Bun.file(nodePath.join(API_SRC, file)).text();
    if (LEGISLATION_AST_COLUMN_READ.test(source)) {
      readers.push(file);
    }
  }

  expect(readers.toSorted()).toEqual([...LEGISLATION_AST_COLUMN_OWNERS]);
});
