// Preloaded into every Bun process that runs several script tests
// (scripts/run-unlisted-script-tests.ts). The runner starts each test whose
// static imports reach the API test environment in a process of its own; a
// test that reaches it through a computed import path would seed it in a
// shared process, after other tests may already have loaded API modules.
// Refuse that load instead of letting the outcome follow the file order.
import { panic } from "better-result";
import { plugin } from "bun";
import { realpathSync } from "node:fs";
import path from "node:path";

import { API_TEST_ENVIRONMENT_PATH } from "./api-test-environment";

// This checkout's module only, by the path as given and as resolved: a
// fixture elsewhere may reuse the name.
const root = path.join(import.meta.dirname, "..");
const escaped = [...new Set([root, realpathSync(root)])].map((directory) =>
  path
    .join(directory, API_TEST_ENVIRONMENT_PATH)
    .replaceAll(/[.*+?^${}()|[\]\\/]/gu, (character) => `\\${character}`),
);

plugin({
  name: "shared-script-test-process",
  setup(build) {
    build.onLoad(
      { filter: new RegExp(`^(?:${escaped.join("|")})$`, "u") },
      () =>
        panic(
          `${API_TEST_ENVIRONMENT_PATH} was loaded in a Bun process shared by several script tests. The runner starts a test that loads it in a process of its own when its import graph shows the load: import it by a literal path.`,
        ),
    );
  },
});
