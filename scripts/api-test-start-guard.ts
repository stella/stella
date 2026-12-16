// The root bunfig.toml preloads this into every `bun test` started at the
// repository root. Bun reads the bunfig of the start directory only, so an API
// test started here would run without the preloads apps/api/bunfig.toml lists.
// The file is refused before it loads, and the error names the command to use.
//
// Not caught: a run started in a folder without a bunfig, such as
// `apps/api/src`. Bun does not look in parent folders, so no preload runs there.
//
// Imports nothing: some root tests run before `bun install`, and a traced
// script test may open only the files it declares.
// `apps/api/scripts` is not covered: CI runs those tests from the root.
const API_TEST_FILE =
  /[\\/]apps[\\/]api[\\/](?<test>(?:src|evals)[\\/].*\.test\.tsx?)$/u;

class ApiTestStartError extends Error {
  override readonly name = "ApiTestStartError";
}

Bun.plugin({
  name: "api-test-start-guard",
  setup: (build) => {
    build.onLoad({ filter: API_TEST_FILE }, ({ path }) => {
      const test = (API_TEST_FILE.exec(path)?.groups?.["test"] ?? path)
        .split("\\")
        .join("/");
      throw new ApiTestStartError(
        `${test} was started at the repository root, without the preloads in apps/api/bunfig.toml. Run: bun run --cwd apps/api test ${test}`,
      );
    });
  },
});
