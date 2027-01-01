import { expect, test } from "bun:test";
import path from "node:path";

import {
  assertNoServerOnlyModules,
  serverOnlyBuildGuard,
} from "../server-only-build-guard";

test("browser chunks reject the modules that name a page's reader", async () => {
  expect(serverOnlyBuildGuard().apply).toBe("build");
  const root = path.resolve(import.meta.dir, "../../..");
  for (const file of [
    "packages/api-contract/src/reader-address-seal.ts",
    "apps/web/src/lib/account/page-reader.logic.ts",
    "apps/web/src/lib/account/page-reader.server.ts",
  ]) {
    const id = path.join(root, file);
    // A renamed module must be renamed in the guard as well.
    expect(await Bun.file(id).exists()).toBe(true);
    for (const spelling of [id, `${id}?v=1`, id.replaceAll("/", "\\")]) {
      expect(() => assertNoServerOnlyModules([spelling])).toThrow(
        "The browser bundle contains a server module",
      );
    }
  }
  expect(() =>
    assertNoServerOnlyModules([
      path.join(root, "packages/api-contract/src/edge-headers.ts"),
      path.join(root, "apps/web/src/lib/account/page-member.ts"),
      path.join(root, "apps/web/src/lib/account/ssr-api-headers.ts"),
    ]),
  ).not.toThrow();
});
