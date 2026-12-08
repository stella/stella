import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  crateSourceFailures,
  findRustEnvHelpers,
  findRustEnvLookups,
  rustModuleOf,
  rustTestOnlyFiles,
} from "./env-dependency-readers";

const reader = {
  type: "crate",
  crate: "example-dirs",
  version: "7.0.0",
  lockfile: "apps/desktop/src-tauri/Cargo.lock",
  file: "src/lin.rs",
} as const;

type Fixture = { cargoRegistrySource: string; root: string };

const withUnpackedCrate = (source: string, run: (fixture: Fixture) => void) => {
  const root = mkdtempSync(path.join(tmpdir(), "env-crate-sources-"));
  try {
    const cargoRegistrySource = path.join(root, "registry-src");
    const crateRoot = path.join(cargoRegistrySource, "example-dirs-7.0.0");
    mkdirSync(path.join(crateRoot, "src"), { recursive: true });
    writeFileSync(path.join(crateRoot, "src", "lin.rs"), source);
    writeFileSync(path.join(root, "outside.rs"), 'env::var_os("STATE_KEY");\n');
    mkdirSync(path.join(root, "apps", "desktop", "src-tauri"), {
      recursive: true,
    });
    writeFileSync(
      path.join(root, reader.lockfile),
      [
        "[[package]]",
        'name = "example-dirs"',
        'version = "7.0.0"',
        'source = "registry+https://github.com/rust-lang/crates.io-index"',
        "",
      ].join("\n"),
    );
    run({ cargoRegistrySource, root });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};

const LOOKUP =
  'pub fn state_dir() -> Option<PathBuf> { env::var_os("STATE_KEY").map(PathBuf::from) }\n';

describe("crate source verification", () => {
  test("accepts a cited crate file that looks the key up", () => {
    withUnpackedCrate(LOOKUP, (fixture) => {
      expect(
        crateSourceFailures({ ...fixture, readers: { STATE_KEY: reader } }),
      ).toEqual([]);
    });
  });

  test("fails with the expected location when the source is absent", () => {
    withUnpackedCrate(LOOKUP, ({ cargoRegistrySource, root }) => {
      const absent = path.join(cargoRegistrySource, "absent");

      expect(
        crateSourceFailures({
          cargoRegistrySource: absent,
          readers: { STATE_KEY: reader },
          root,
        }),
      ).toEqual([
        `STATE_KEY: the source of example-dirs@7.0.0 is not at ${path.join(absent, "example-dirs-7.0.0")}; run cargo fetch --locked --manifest-path apps/desktop/src-tauri/Cargo.toml.`,
      ]);
    });
  });

  test.each([
    ["a comment", '// env::var_os("STATE_KEY") was read here once.\n'],
    ["a constant", 'const KEY: &str = "STATE_KEY";\n'],
    [
      "a test module",
      '#[cfg(test)]\nmod tests {\n  fn read() { std::env::var_os("STATE_KEY"); }\n}\n',
    ],
  ])("rejects a cited file whose only mention is %s", (_label, source) => {
    withUnpackedCrate(source, (fixture) => {
      expect(
        crateSourceFailures({ ...fixture, readers: { STATE_KEY: reader } }),
      ).toEqual([
        "STATE_KEY: example-dirs@7.0.0 src/lin.rs does not look it up.",
      ]);
    });
  });

  test("rejects a cited file outside the unpacked crate", () => {
    withUnpackedCrate(LOOKUP, (fixture) => {
      expect(
        crateSourceFailures({
          ...fixture,
          readers: { STATE_KEY: { ...reader, file: "../../outside.rs" } },
        }),
      ).toEqual([
        "STATE_KEY: example-dirs@7.0.0 ../../outside.rs resolves outside the crate.",
      ]);
    });
  });

  test("rejects a crate version the lockfile does not lock", () => {
    withUnpackedCrate(LOOKUP, (fixture) => {
      expect(
        crateSourceFailures({
          ...fixture,
          readers: { STATE_KEY: { ...reader, version: "7.0.1" } },
        }),
      ).toEqual([
        "STATE_KEY: DEPENDENCY_ENV_READERS cites example-dirs@7.0.1, which apps/desktop/src-tauri/Cargo.lock does not lock from crates.io.",
      ]);
    });
  });
});

describe("Rust lookups outside test-only items", () => {
  test.each([
    [
      "a cfg(test) const",
      '#[cfg(test)]\nconst KEY: Option<&str> = option_env!("READ_KEY");',
    ],
    [
      "a cfg(test) static",
      '#[cfg(test)]\nstatic KEY: Option<&str> = option_env!("READ_KEY");',
    ],
    [
      "a cfg(all(test, unix)) fn",
      '#[cfg(all(test, unix))]\nfn read() -> Option<String> { std::env::var("READ_KEY").ok() }',
    ],
    [
      "a cfg(all(unix, test)) let statement",
      'fn main() {\n  #[cfg(all(unix, test))]\n  let key = std::env::var("READ_KEY");\n}',
    ],
    [
      "a cfg(test) macro",
      '#[cfg(test)]\nmacro_rules! key { () => { env!("READ_KEY") }; }',
    ],
    [
      "a cfg(test) brace-delimited macro invocation",
      '#[cfg(test)]\nthread_local! {\n  static KEY: Option<String> = std::env::var("READ_KEY").ok();\n}',
    ],
  ])("ignores %s", (_label, text) => {
    expect(findRustEnvLookups(text)).toEqual({ type: "names", names: [] });
  });

  test.each([
    [
      "a cfg(any(test, unix)) const, which non-test builds enable",
      '#[cfg(any(test, unix))]\nconst KEY: Option<&str> = option_env!("READ_KEY");',
    ],
    [
      "a cfg(not(test)) const",
      '#[cfg(not(test))]\nconst KEY: Option<&str> = option_env!("READ_KEY");',
    ],
    [
      "a lookup after a test-only const",
      '#[cfg(test)]\nconst KEY: &str = "x";\nconst VALUE: Option<&str> = option_env!("READ_KEY");',
    ],
    [
      "a lookup after a test-only brace-delimited macro invocation",
      '#[cfg(test)]\nthread_local! {\n  static HELD: u8 = 0;\n}\n\nfn read() -> Option<String> { std::env::var("READ_KEY").ok() }',
    ],
    [
      "a lookup after a test-only macro invocation by path",
      '#[cfg(test)]\nstd::thread_local! { static HELD: u8 = 0; }\nfn read() -> Option<String> { std::env::var("READ_KEY").ok() }',
    ],
    [
      "a lookup after a test-only parenthesised macro invocation",
      '#[cfg(test)]\nmake_tests!(a, b);\nfn read() -> Option<String> { std::env::var("READ_KEY").ok() }',
    ],
  ])("counts %s", (_label, text) => {
    expect(findRustEnvLookups(text)).toEqual({
      type: "names",
      names: ["READ_KEY"],
    });
  });
});

describe("Rust environment helpers", () => {
  test.each([
    [
      "a function looking up its &str parameter",
      "pub fn memory_only(env: &str) -> bool {\n  if std::env::var_os(env).is_some() { return false; }\n  true\n}",
      ["memory_only"],
    ],
    [
      "a function looking up something else",
      'fn other(env: &str) -> bool { std::env::var_os("READ_KEY").is_some() && !env.is_empty() }',
      [],
    ],
    [
      "a test-only helper",
      "#[cfg(test)]\nfn memory_only(env: &str) -> bool { std::env::var_os(env).is_some() }",
      [],
    ],
    [
      "a function whose later code looks the parameter up elsewhere",
      "fn first(env: &str) -> bool { !env.is_empty() }\nfn second(env: &str) -> bool { std::env::var(env).is_ok() }",
      ["second"],
    ],
  ])("finds %s", (_label, text, names) => {
    expect(findRustEnvHelpers(text)).toEqual({ type: "names", names });
  });

  const scope = {
    module: "crate::reader",
    helpers: new Set([
      "crate::store::memory_only",
      "crate::reader::local_only",
    ]),
  };

  test.each([
    [
      "a key literal by crate path",
      'fn read() { crate::store::memory_only("READ_KEY"); }',
      ["READ_KEY"],
    ],
    [
      "a constant split across lines, by a super path",
      'const NAME: &str =\n  "READ_KEY";\nfn read() { super::store::memory_only(NAME); }',
      ["READ_KEY"],
    ],
    [
      "a helper of the same module",
      'fn read() { local_only("READ_KEY"); }',
      ["READ_KEY"],
    ],
    [
      "a helper imported by name",
      'use crate::store::memory_only;\nfn read() { memory_only("READ_KEY"); }',
      ["READ_KEY"],
    ],
    [
      "a helper's module imported in a nested group",
      'use crate::{\n  other::Thing,\n  store::{self, Key},\n};\nfn read() { store::memory_only("READ_KEY"); }',
      ["READ_KEY"],
    ],
    [
      "a same-named function of an unrelated module",
      'fn read() { other::memory_only("READ_KEY"); }',
      [],
    ],
    [
      "a same-named function of the module, not the helper's",
      'fn read() { memory_only("READ_KEY"); }',
      [],
    ],
    [
      "a same-named method",
      'fn read(store: Store) { store.memory_only("READ_KEY"); }',
      [],
    ],
    [
      "a constant only a test module declares",
      '#[cfg(test)]\nmod tests { const NAME: &str = "READ_KEY"; }\nfn read(NAME: &str) { local_only(NAME); }',
      [],
    ],
    [
      "a constant a closure parameter shadows",
      'const NAME: &str = "READ_KEY";\nfn read() { names.iter().map(|NAME| local_only(NAME)); }',
      [],
    ],
    [
      "the helper's own parameter",
      "pub fn local_only(env: &str) -> bool { std::env::var_os(env).is_some() }",
      [],
    ],
  ])("resolves a helper call with %s", (_label, text, names) => {
    expect(findRustEnvLookups(text, scope)).toEqual({
      type: "names",
      names,
    });
  });
});

describe("Rust modules", () => {
  test.each([
    ["apps/desktop/src-tauri/src/lib.rs", "crate"],
    ["apps/desktop/src-tauri/src/local_store.rs", "crate::local_store"],
    [
      "apps/desktop/src-tauri/src/desktop_runner/mod.rs",
      "crate::desktop_runner",
    ],
    [
      "apps/desktop/src-tauri/crates/signing/src/windows/tests.rs",
      "crate::windows::tests",
    ],
  ])("places %s at %s", (file, module) => {
    expect(rustModuleOf(file)?.module).toBe(module);
  });

  test("finds files only test-only module declarations include", () => {
    const sources = new Map(
      Object.entries({
        "src/lib.rs": [
          "mod store;",
          "#[cfg(test)]\nmod tests;",
          "#[cfg(all(test, unix))]\n#[allow(dead_code)]\npub(crate) mod harness;",
          '#[cfg(test)]\n#[path = "store_tests.rs"]\nmod store_tests;',
          "#[cfg(any(test, unix))]\nmod shared;",
          "mod tests_named;",
        ].join("\n"),
        "src/store.rs": "#[cfg(test)]\nmod tests;",
        "src/store/tests.rs": "",
        "src/store_tests.rs": "",
        "src/tests.rs": "mod fixtures;",
        "src/tests/fixtures.rs": "",
        "src/harness/mod.rs": "",
        "src/shared.rs": "",
        "src/tests_named/tests.rs": "",
        "src/tests_named.rs": "mod tests;",
      }),
    );
    const outcome = rustTestOnlyFiles(sources);
    expect(
      outcome.type === "files" ? [...outcome.files].toSorted() : outcome,
    ).toEqual([
      "src/harness/mod.rs",
      "src/store/tests.rs",
      "src/store_tests.rs",
      "src/tests.rs",
      "src/tests/fixtures.rs",
    ]);
  });
});
