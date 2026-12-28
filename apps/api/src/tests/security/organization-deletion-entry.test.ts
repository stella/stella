import { beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";

const apiRoot = path.resolve(import.meta.dir, "../../..");

// Deleting an organization cascades its audit trail, so every deletion has to
// pass the audit archive precondition. The precondition lives inside the one
// function that deletes the organization row, and these censuses keep it the
// only one: a second deletion path would have to change them on purpose.
const ORGANIZATION_ROW_DELETE =
  /\.delete\(\s*organization\s*\)|DELETE\s+FROM\s+(?:public\.)?"?organization"?\b|\bdeleteOrganization\s*\(/iu;
const ALLOWED_ROW_DELETERS = ["src/lib/organization-storage-teardown.ts"];

const DELETION_OWNER_CALL = /\bcompleteOrganizationDeletion\s*\(/u;
const ALLOWED_OWNER_CALLERS = ["src/lib/auth.ts"];

const isTestSource = (relativePath: string) =>
  relativePath.includes(".test.") ||
  relativePath.startsWith("src/tests/") ||
  relativePath.includes("/__fixtures__/");

let productionSources: { relativePath: string; source: string }[] = [];

// One read of the tree serves every census below.
beforeAll(async () => {
  const relativePaths = await Array.fromAsync(
    new Bun.Glob("{src,scripts}/**/*.{ts,tsx}").scan({ cwd: apiRoot }),
  );
  productionSources = await Promise.all(
    relativePaths
      .filter((relativePath) => !isTestSource(relativePath))
      .map(async (relativePath) => ({
        relativePath,
        source: await Bun.file(path.join(apiRoot, relativePath)).text(),
      })),
  );
});

describe("organization deletion entry points", () => {
  test("only the deletion owner deletes an organization row", () => {
    const deleters: string[] = [];
    for (const { relativePath, source } of productionSources) {
      if (ORGANIZATION_ROW_DELETE.test(source)) {
        deleters.push(relativePath);
      }
    }
    expect(deleters.toSorted()).toEqual(ALLOWED_ROW_DELETERS);
  });

  test("the organization plugin's delete hook is the deletion owner's only caller", () => {
    const callers: string[] = [];
    for (const { relativePath, source } of productionSources) {
      // The owner's own definition names it without calling it.
      const calls = source.replaceAll(
        /export const completeOrganizationDeletion\s*=/gu,
        "",
      );
      if (DELETION_OWNER_CALL.test(calls)) {
        callers.push(relativePath);
      }
    }
    expect(callers.toSorted()).toEqual(ALLOWED_OWNER_CALLERS);
  });

  test("only the deletion owner grants the organization delete guard", () => {
    // The database refuses every organization row delete that its
    // transaction did not name in this setting (migration
    // 20261101222534_organization_delete_owner_guard); this census keeps the
    // setting in the owner's hands.
    const granters: string[] = [];
    for (const { relativePath, source } of productionSources) {
      if (
        /\bSETTING_ORGANIZATION_DELETION_IDS\b|app\.organization_deletion_ids/u.test(
          source,
        )
      ) {
        granters.push(relativePath);
      }
    }
    expect(granters.toSorted()).toEqual([
      "src/db/rls.ts",
      "src/lib/organization-storage-teardown.ts",
    ]);
  });
});
