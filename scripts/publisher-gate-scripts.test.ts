// Every script that can send a publisher request registers the request gate
// first. Any script can, so this reads them all; the bundles an image ships are
// checked with their Valkey grants, in valkey-acl-reachability.test.ts.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";

import {
  findPublisherGateScripts,
  PUBLISHER_GATE_HOOK,
  PUBLISHER_GATE_INSTALLER,
  PUBLISHER_GATE_REGISTRARS,
} from "./publisher-gate-scripts.ts";
import { isDerivedOutput, unresolvedSpecifiers } from "./unresolved-imports.ts";

const ROOT = path.join(import.meta.dirname, "..");

/**
 * Scripts whose own code names something that can read the gate, but that
 * need no registration of their own. One that sends a request all the same
 * stops before it: there is no default gate.
 */
const UNREGISTERED_GATE_SCRIPTS = {
  "apps/api/scripts/reparse-case-law-fixtures.ts":
    "Takes the parsers from the adapters and parses stored payloads.",
  "apps/api/scripts/update-structure-fidelity-baseline.ts":
    "Collects recorded fixtures through collectParserOutputs, which registers their gate.",
  "apps/api/src/handlers/case-law/ingestion/adapters/__fixtures__/pl-kio-memory-child.ts":
    "Takes the parser from the adapter and parses a synthetic document.",
  "apps/api/src/scripts/fold-pl-courts-reasons.ts":
    "Rewrites stored rows; its backfill is declared to send no publisher request.",
  "apps/api/src/tests/fixtures/case-law-reread-interrupt.db.fixture.ts":
    "Rereads one stored original its parent test hands over.",
} as const satisfies Record<string, string>;

/**
 * Route handlers that send a publisher request. Only the API server runs
 * them, and it registers first; every other script that loads the route table
 * reads it as data.
 */
const SERVER_ONLY_GATE_MODULES = [
  "apps/api/src/handlers/case-law/decisions/dev-reparse.ts",
];

/** What the walk from a script to the gate cannot follow, and why it may stop there. */
const UNFOLLOWED_GATE_MODULES = {
  "apps/api/src/handlers/case-law/ingestion/adapters/eu-ecj.ts":
    "Registers its recovery reader while it loads; nothing calls the reader then.",
  "packages/start-runtime/src/local-module-loader.ts":
    "Loads the server build a web app names.",
  "scripts/check-grant-release-order.ts": "Loads the declared grant maps.",
  "scripts/check-migration-baseline.ts": "Loads a list of rule ids.",
  "scripts/check-migration-schema.ts": "Loads the schema declarations.",
  "scripts/check-oxlint-rule-coverage.ts": "Loads the lint plugins.",
  "scripts/check-published-exports.ts":
    "Loads the published packages' entries.",
  "scripts/codemod-icons.ts": "Loads the icon package.",
  "scripts/e2e-timing-reporters.ts": "Loads the browser-test configurations.",
  "scripts/generate-mobile-folio-fonts.ts": "Loads the font catalogue.",
  "scripts/generate-online-migration-entries.ts": "Loads migration entries.",
  "scripts/lambda/bootstrap.ts": "Loads the function's own bundle.",
  "scripts/mutation-query-census.ts":
    "Loads the query library the web app installed.",
  "scripts/pr-regeneration.ts": "Loads the generated-file registry.",
  "scripts/record-eu-provision-reference.ts": "Loads a recorded baseline.",
} as const satisfies Record<string, string>;

/** The gate that admits everything at once, for requests that are stubs. */
const UNPACED_PUBLISHER_GATE =
  "packages/case-law-ingestion-core/src/test-fixtures/unpaced-publisher-gate.ts";

/** Everything outside a test file that loads the unpaced gate, at any depth. */
const UNPACED_GATE_IMPORTERS = [
  // Parses recorded responses into the committed goldens.
  "apps/api/scripts/update-parser-goldens.ts",
  // The API's test preload.
  "apps/api/src/tests/publisher-gate-preload.ts",
];

/** Test files that name the unpaced gate, to build on it or put it back. */
const UNPACED_GATE_TESTS = [
  "apps/api/scripts/capture-parser-fixture.test.ts",
  "apps/api/src/handlers/case-law/decisions/dev-reparse.test.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/eu-ecj.smoke.test.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/publisher-request-gate.test.ts",
  // Returns to its file's own gate after one test of the shared one.
  "apps/api/src/handlers/case-law/ingestion/reconciliation-engine.db.test.ts",
  // Fixture-only engine tests; sends no real publisher requests.
  "apps/api/src/handlers/case-law/ingestion/reconciliation-parser-brake-engine.db.test.ts",
  "apps/api/src/tests/helpers/live-publisher-gate.test.ts",
  "packages/case-law-adapters/src/pl-tk-session.test.ts",
  "packages/case-law-adapters/src/publisher-page.property.test.ts",
  "packages/case-law-adapters/src/publisher-read-evidence.test.ts",
];

/** Everything outside a test file that can register a gate of its own. */
const GATE_REGISTRARS = [
  "apps/api/scripts/reread.ts",
  ...UNPACED_GATE_IMPORTERS,
  // The shared gate.
  PUBLISHER_GATE_INSTALLER,
  "apps/api/src/tests/helpers/live-publisher-gate.ts",
  // Answers every request with a recorded response.
  "scripts/parser-output-fixtures.ts",
];

let gateScripts: ReturnType<typeof findPublisherGateScripts> | undefined;
/** The repository's gate scripts, read once for the tests that ask of them. */
const repositoryGateScripts = () =>
  (gateScripts ??= findPublisherGateScripts({
    root: ROOT,
    passOver: new Set(SERVER_ONLY_GATE_MODULES),
  }));

test("every script that can send a publisher request registers the gate first", () => {
  const { registrars, registrationIn, scripts, unfollowed, unresolved } =
    repositoryGateScripts();
  // A module the walk cannot follow is read by hand before it is listed.
  expect([...unfollowed.keys()].toSorted(compareCodeUnit)).toEqual(
    Object.keys(UNFOLLOWED_GATE_MODULES).toSorted(compareCodeUnit),
  );
  expect(registrars().toSorted(compareCodeUnit)).toEqual(
    GATE_REGISTRARS.toSorted(compareCodeUnit),
  );
  expect(
    [...unresolved].flatMap((file) =>
      unresolvedSpecifiers(file)
        .filter((target) => !isDerivedOutput(target.replace(/\.js$/u, "")))
        .map((target) => `${file} -> ${target}`),
    ),
  ).toEqual([]);
  const registrations = scripts.map(({ file, registration, through }) => {
    const registrar = PUBLISHER_GATE_REGISTRARS.get(file);
    return {
      file,
      through,
      registration:
        registrar === undefined ? registration : registrationIn(registrar),
    };
  });
  expect(
    registrations.filter(
      ({ file, registration }) =>
        registration.type !== "first" &&
        !Object.hasOwn(UNREGISTERED_GATE_SCRIPTS, file),
    ),
  ).toEqual([]);
  // An entry that registers, or no longer reaches the gate, leaves the list.
  expect(
    registrations
      .filter(({ registration }) => registration.type === "none")
      .map(({ file }) => file)
      .toSorted(compareCodeUnit),
  ).toEqual(Object.keys(UNREGISTERED_GATE_SCRIPTS).toSorted(compareCodeUnit));
});

test("the unpaced gate is loaded only where it is listed", () => {
  const { importersOf } = repositoryGateScripts();
  expect(importersOf(UNPACED_PUBLISHER_GATE).toSorted(compareCodeUnit)).toEqual(
    [...UNPACED_GATE_IMPORTERS, ...UNPACED_GATE_TESTS].toSorted(
      compareCodeUnit,
    ),
  );
});

const GATE_SCRIPT_MODULES = {
  [PUBLISHER_GATE_HOOK]: `export const getPublisherRequestGate = () => gate;
export const registerPublisherRequestGate = () => {};`,
  "client.ts": `import { getPublisherRequestGate } from "./${PUBLISHER_GATE_HOOK}";
export class ReadError extends Error {}
export const readPage = async () => getPublisherRequestGate();`,
  "registry.ts": `import { readPage } from "./client.ts";
const readers = new Map();
readers.set("page", readPage);
export { readers };
export * from "./client.ts";`,
};

test("a test that loads the unpaced gate, itself or through a helper, is an importer", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "unpaced-gate-importers-"));
  try {
    const files = {
      "unpaced.ts": "export const UNPACED = {};",
      "helper.ts": 'export { UNPACED } from "./unpaced.ts";',
      "direct.test.ts": 'import { UNPACED } from "./unpaced.ts"; UNPACED;',
      "indirect.spec.ts": 'import { UNPACED } from "./helper.ts"; UNPACED;',
      "apart.test.ts": "export {};",
    };
    for (const [file, text] of Object.entries(files)) {
      await Bun.write(path.join(root, file), text);
    }
    const { importersOf } = findPublisherGateScripts({
      root,
      files: Object.keys(files),
    });
    expect(importersOf("unpaced.ts").toSorted(compareCodeUnit)).toEqual([
      "direct.test.ts",
      "helper.ts",
      "indirect.spec.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["script.ts", "broken.test.ts"])(
  "a source that does not parse stops the walk by its name: %s",
  async (file) => {
    const root = mkdtempSync(path.join(tmpdir(), "unparsed-gate-source-"));
    try {
      await Bun.write(path.join(root, file), "export const = ;");
      expect(() =>
        findPublisherGateScripts({ root, files: [file] }).importersOf("a.ts"),
      ).toThrow(`Cannot parse ${file}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each([
  ["await import(process.argv[2]);", ["loader.ts"]],
  [`await import(\`./\${process.argv[2]}.ts\`);`, ["loader.ts"]],
  ["await import(/* the module asked for */ process.argv[2]);", ["loader.ts"]],
  ["await import /* spaced */ (process.argv[2]);", ["loader.ts"]],
  ['await import("./apart.ts" + process.argv[2]);', ["loader.ts"]],
  [String.raw`await import("./apart.ts\")" + process.argv[2]);`, ["loader.ts"]],
  ['await import("./apart.ts");', []],
  ["await import(`./apart.ts`);", []],
  ["// import(process.argv[2])", []],
])(
  "a script apart from the gate that loads %s through a helper is reported as unfollowed: %j",
  async (statement, expected) => {
    const root = mkdtempSync(path.join(tmpdir(), "computed-gate-imports-"));
    try {
      const files = {
        "apart.ts": "export const apart = 1;",
        "loader.ts": `export const load = async () => { ${statement}
};`,
        "script.ts": 'import { load } from "./loader.ts"; await load();',
      };
      for (const [file, text] of Object.entries(files)) {
        await Bun.write(path.join(root, file), text);
      }
      const { scripts, unfollowed } = findPublisherGateScripts({
        root,
        files: ["script.ts"],
      });
      expect(scripts).toEqual([]);
      expect([...unfollowed.keys()]).toEqual(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a script whose helper imports a missing module is reported as unresolved", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "missing-gate-imports-"));
  try {
    const files = {
      "helper.ts":
        'import { absent } from "./absent.ts"; export const run = () => absent();',
      "script.ts": 'import { run } from "./helper.ts"; run();',
    };
    for (const [file, text] of Object.entries(files)) {
      await Bun.write(path.join(root, file), text);
    }
    const { unresolved } = findPublisherGateScripts({
      root,
      files: ["script.ts"],
    });
    expect([...unresolved]).toEqual(["helper.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const registrationOfScript = async (source: string) => {
  const root = mkdtempSync(path.join(tmpdir(), "publisher-gate-scripts-"));
  try {
    const files = {
      ...GATE_SCRIPT_MODULES,
      "script.ts": `import { registerPublisherRequestGate } from "./${PUBLISHER_GATE_HOOK}";
import { ReadError, readPage } from "./client.ts";
import { readers } from "./registry.ts";
${source}`,
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      await Bun.write(path.join(root, file), text);
    }
    const { scripts } = findPublisherGateScripts({
      root,
      files: ["script.ts"],
    });
    const registration = scripts.at(0)?.registration;
    return registration?.type === "misplaced"
      ? registration.reason
      : (registration?.type ?? "not a gate script");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test.each([
  ["await readPage();", "none"],
  ['await readers.get("page")();', "none"],
  ['const { readPage: read } = await import("./registry.ts"); read();', "none"],
  ["const { readPage: read } = await import(`./registry.ts`); read();", "none"],
  ["registerPublisherRequestGate(); await readPage();", "first"],
  [
    "const main = async () => { registerPublisherRequestGate(); await readPage(); }; if (import.meta.main) { await main(); }",
    "first",
  ],
  [
    "export const run = async () => await readPage(); if (import.meta.main) { registerPublisherRequestGate(); await run(); }",
    "first",
  ],
  [
    "export const run = async () => await readPage(); registerPublisherRequestGate(); if (import.meta.main) { await run(); }",
    "registers in every process that imports it",
  ],
  [
    'if (process.argv[2] === "a") { registerPublisherRequestGate(); await readPage(); } else { await readPage(); }',
    "registers only in a branch",
  ],
  [
    'const a = async () => { registerPublisherRequestGate(); await readPage(); }; if (process.argv[2] === "a") { await a(); } else { await readPage(); }',
    "registers only in a branch",
  ],
  [
    'const main = async () => { if (process.argv[2] === "a") { await readPage(); return; } registerPublisherRequestGate(); await readPage(); }; await main();',
    `registers after client.ts: export readPage`,
  ],
  [
    "const main = async () => { registerPublisherRequestGate(); await main(); }; readPage();",
    "registers only when it calls itself",
  ],
  ["console.log(new ReadError().message);", "not a gate script"],
  [
    'const { ReadError: Failure } = await import("./client.ts"); new Failure();',
    "not a gate script",
  ],
  ["export const read = readPage;", "not a gate script"],
])("the script check reads %s as: %s", async (source, expected) => {
  expect(await registrationOfScript(source)).toBe(expected);
});
