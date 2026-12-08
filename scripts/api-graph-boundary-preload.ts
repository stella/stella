// Preloaded into the script test processes that do not load the API graph.
// The runner places a test by its static imports; a test that reaches the API
// graph another way (a computed import path) would load it in a process
// without the API test environment, where the outcome depends on what ran
// before it. Refuse that load instead.
import { panic } from "better-result";
import { plugin } from "bun";
import { realpathSync } from "node:fs";
import path from "node:path";

import { API_GRAPH_MODULES } from "./api-graph-modules";

// This checkout's modules only: a fixture elsewhere may reuse the names.
const root = realpathSync(path.join(import.meta.dirname, ".."));

const escaped = API_GRAPH_MODULES.map((module) =>
  path
    .join(root, module)
    .replaceAll(/[.*+?^${}()|[\]\\/]/gu, (character) => `\\${character}`),
);

plugin({
  name: "api-graph-boundary",
  setup(build) {
    build.onLoad(
      { filter: new RegExp(`^(?:${escaped.join("|")})$`, "u") },
      ({ path: loaded }) =>
        panic(
          `${loaded} was loaded by a script test the runner placed without the API test environment. The runner preloads that environment for tests whose static imports reach the API graph: import the API module by a literal path.`,
        ),
    );
  },
});
