import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { lintSingleRule } from "../.oxlint-plugins/__tests__/lint-single-rule.ts";
import {
  MEMBER_RUN_QUEUES,
  MEMBER_RUN_SCHEDULER_TASKS,
} from "../apps/api/src/lib/member-run-queues.ts";
import {
  trackedPaths,
  untrackedPaths,
} from "../packages/scripts/src/git-tracked-paths.ts";
import {
  type Node,
  parseSource,
  type Statement,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import type { OwnershipEntry } from "./ownership";
import {
  OWNERSHIP,
  renderOwnershipDocument,
  ROOT_CONNECTION_DOORS,
  SCHEMA_INTROSPECTION,
  validateOwnership,
  withSchemaIntrospection,
} from "./ownership";
import { loadOwnershipDeclarations } from "./ownership-loader.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const entry = (overrides: Partial<OwnershipEntry>): OwnershipEntry => ({
  id: "example",
  capability: "An example capability",
  owner: ["scripts/ownership.ts"],
  summary: "One owner so the behavior is decided once.",
  enforcement: { kind: "none" },
  ...overrides,
});

const withDirectory = (exercise: (root: string) => void) => {
  const root = mkdtempSync(path.join(tmpdir(), "ownership-"));
  try {
    exercise(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};

const run = (root: string, command: string[]) => {
  const result = Bun.spawnSync(command, {
    cwd: root,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  return output;
};

describe("ownership file loading", () => {
  test("imports the receipt ownership declaration without handler files", () => {
    withDirectory((root) => {
      const directory = path.join(root, "scripts/ownership");
      mkdirSync(directory, { recursive: true });
      copyFileSync(
        path.join(
          repoRoot,
          "scripts/ownership/request-idempotency-receipts.ts",
        ),
        path.join(directory, "request-idempotency-receipts.ts"),
      );
      symlinkSync(
        path.join(repoRoot, "node_modules"),
        path.join(root, "node_modules"),
        "dir",
      );
      const output = run(root, [
        process.execPath,
        "-e",
        'const {default: entry} = await import("./scripts/ownership/request-idempotency-receipts.ts"); console.log(entry.id);',
      ]);
      expect(output.trim()).toBe("request-idempotency-receipts");
    });
  });

  test("loads every row in filename order and ignores documentation", () => {
    withDirectory((root) => {
      for (const id of ["z-last", "a-first"]) {
        writeFileSync(
          path.join(root, `${id}.ts`),
          `export default ${JSON.stringify(entry({ id }))};`,
        );
      }
      writeFileSync(path.join(root, "notes.md"), "not a row");
      expect(
        loadOwnershipDeclarations(pathToFileURL(`${root}/`)).map(
          ({ id }) => id,
        ),
      ).toEqual(["a-first", "z-last"]);
    });
  });

  test("rejects duplicate ids across files through the filename contract", () => {
    withDirectory((root) => {
      for (const file of ["example", "other"]) {
        writeFileSync(
          path.join(root, `${file}.ts`),
          `export default ${JSON.stringify(entry({}))};`,
        );
      }
      expect(() =>
        loadOwnershipDeclarations(pathToFileURL(`${root}/`)),
      ).toThrow("ownership filename must match id: other.ts (example)");
    });
  });

  test("loads the same registry under the CI lint runtime", () => {
    const output = run(repoRoot, [
      process.execPath,
      "--input-type=module",
      "-e",
      'const { OWNERSHIP, renderOwnershipDocument } = await import("./scripts/ownership.ts"); console.log(JSON.stringify({entries: OWNERSHIP.map(({summary, ...entry}) => entry), document: renderOwnershipDocument(OWNERSHIP)}));',
    ]);
    expect(JSON.parse(output.split("\n").at(0) ?? "")).toEqual({
      entries: OWNERSHIP.map(({ summary, ...declaration }) => declaration),
      document: renderOwnershipDocument(OWNERSHIP),
    });
  });
});

test("independent row additions merge cleanly and pass the production check", () => {
  withDirectory((root) => {
    const write = (file: string, contents: string) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), contents);
    };
    for (const file of [
      "scripts/ownership.ts",
      "scripts/ownership-types.ts",
      "scripts/ownership-loader.ts",
      "scripts/generated-artifacts.ts",
      "packages/scripts/src/generated-artifact-format.ts",
      "packages/scripts/src/syntax-tree.ts",
      "scripts/schema-introspection.ts",
      "scripts/ownership/status-transition.ts",
      ".oxlint-plugins/module-id.ts",
      ".oxlint-plugins/database-access.ts",
      "apps/api/src/lib/db/status-tables.gen.ts",
      "apps/api/src/lib/lists/sanctions/monitoring-transition-identities.ts",
      "bunfig.toml",
    ]) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      copyFileSync(path.join(repoRoot, file), path.join(root, file));
    }
    for (const { path: file } of SCHEMA_INTROSPECTION) {
      write(
        file,
        file === "apps/api/src/db/schema.ts"
          ? 'export * from "./schema/metadata.ts";\n'
          : 'import * as schema from "@/api/db/schema";\nexport const names = Object.keys(schema);\n',
      );
    }
    write(
      "apps/api/src/db/schema/metadata.ts",
      'export const tableName = "metadata";\n',
    );
    write("apps/api/src/lib/db/transitions.ts", "export {};\n");
    write("apps/api/src/lib/db/file-object-transitions.ts", "export {};\n");
    write(".gitignore", "node_modules\n");
    symlinkSync(
      path.join(repoRoot, "node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    const git = (...args: string[]) => run(root, ["git", ...args]);
    const ownership = (mode: string) =>
      run(root, [process.execPath, "scripts/ownership.ts", mode]);
    const commit = () => {
      git("add", ".");
      git("commit", "-m", "fixture");
    };
    git("init", "-b", "base");
    git("config", "user.name", "Ownership fixture");
    git("config", "user.email", "ownership@example.invalid");
    ownership("--write");
    commit();
    for (const id of ["adjacent-a", "adjacent-b"]) {
      git("switch", "-c", id, "base");
      write(
        `scripts/ownership/${id}.ts`,
        `import type { OwnershipEntry } from "../ownership-types.ts";\nexport default ${JSON.stringify(entry({ id }))} as const satisfies OwnershipEntry;\n`,
      );
      ownership("--write");
      expect(git("diff", "--name-only", "base")).toBe("");
      expect(untrackedPaths(root).toSorted()).toEqual([
        `docs/module-ownership/${id}.md`,
        `scripts/ownership/${id}.ts`,
      ]);
      commit();
    }
    git("merge", "--no-edit", "adjacent-a");
    expect(ownership("--check")).toContain("ownership: OK (3 rows");
    const printed = ownership("--print");
    expect(printed).toContain("`adjacent-a`");
    expect(printed).toContain("`adjacent-b`");
    write("docs/module-ownership/adjacent-a.md", "stale\n");
    const stale = Bun.spawnSync(
      [process.execPath, "scripts/ownership.ts", "--check"],
      { cwd: root },
    );
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).toContain(
      "docs/module-ownership/adjacent-a.md is stale",
    );
    ownership("--write");
    write("docs/module-ownership/orphan.md", "orphan\n");
    const orphan = Bun.spawnSync(
      [process.execPath, "scripts/ownership.ts", "--check"],
      { cwd: root },
    );
    expect(orphan.exitCode).toBe(1);
    expect(orphan.stderr.toString()).toContain(
      "obsolete ownership document: docs/module-ownership/orphan.md",
    );
    ownership("--write");
    expect(ownership("--check")).toContain("ownership: OK");
  });
}, 30_000);

describe("renderOwnershipDocument", () => {
  test("every relative link in a generated row document resolves to a file", () => {
    for (const { id } of OWNERSHIP) {
      const document = pathToFileURL(
        path.join(repoRoot, `docs/module-ownership/${id}.md`),
      );
      const links = [
        ...readFileSync(document, "utf-8").matchAll(/\]\(([^)\s]+)\)/gu),
      ];
      expect(links.length, id).toBeGreaterThan(0);
      for (const link of links) {
        const target = link.at(1);
        if (target === undefined) {
          throw new TypeError("Markdown link requires a destination");
        }
        if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/iu.test(target)) {
          continue;
        }
        const resolved = new URL(target, document);
        expect(
          existsSync(resolved) && statSync(resolved).isFile(),
          `${id}: ${target}`,
        ).toBe(true);
      }
    }
  });

  test("evaluates dynamic scope only when rendering its document", () => {
    let calls = 0;
    const declaration = withSchemaIntrospection(
      entry({
        summary: () => {
          calls += 1;
          return "Declared create scope";
        },
        enforcement: {
          kind: "import",
          specifiers: ["@/api/db/schema"],
          allowed: [],
        },
      }),
    );
    expect(calls).toBe(0);
    expect(renderOwnershipDocument([declaration])).toContain(
      "Declared create scope",
    );
    expect(calls).toBe(1);
  });

  test("renders the same bytes for the same table", () => {
    expect(renderOwnershipDocument(OWNERSHIP)).toBe(
      renderOwnershipDocument(OWNERSHIP),
    );
  });

  test("renders a global-member row as its full member chain", () => {
    expect(
      renderOwnershipDocument([
        entry({
          enforcement: {
            kind: "global-member",
            object: "navigator",
            path: ["clipboard", "writeText"],
            allowed: [],
          },
        }),
      ]),
    ).toContain("global `navigator.clipboard.writeText`");
  });

  test("renders a member-call row with its scope", () => {
    expect(
      renderOwnershipDocument([
        entry({
          enforcement: {
            kind: "member-call",
            method: "getState",
            within: ["apps/api/src/"],
            allowed: [],
          },
        }),
      ]),
    ).toContain("call `.getState()` in `apps/api/src/`");
  });

  test("renders the receiver of a member-call row that names one", () => {
    expect(
      renderOwnershipDocument([
        entry({
          enforcement: {
            kind: "member-call",
            method: "setActive",
            on: "organization",
            within: ["apps/web/src/"],
            allowed: [],
          },
        }),
      ]),
    ).toContain("call `organization.setActive()` in `apps/web/src/`");
  });

  test("renders a function-call row with its scope", () => {
    expect(
      renderOwnershipDocument([
        entry({
          enforcement: {
            kind: "function-call",
            name: "extractId",
            within: [
              "apps/api/src/lib/legal-search/",
              "apps/api/src/handlers/",
            ],
            allowed: [],
          },
        }),
      ]),
    ).toContain(
      "call `extractId()` in `apps/api/src/lib/legal-search/`, `apps/api/src/handlers/`",
    );
  });

  test("renders a table-column row with each owned column and implicit selections", () => {
    expect(
      renderOwnershipDocument([
        entry({
          enforcement: {
            kind: "table-column-read",
            specifiers: ["@/api/db/schema"],
            table: "auditLogs",
            columns: ["changes", "metadata"],
            allowed: [],
          },
        }),
      ]),
    ).toContain(
      "read `auditLogs.changes`, `auditLogs.metadata`, including implicit full-row selections",
    );
  });

  test("renders one row per entry, keyed by id", () => {
    const rendered = renderOwnershipDocument(OWNERSHIP);
    for (const { id } of OWNERSHIP) {
      expect(rendered).toContain(`| \`${id}\` — `);
    }
  });
});

describe("validateOwnership", () => {
  test("accepts the committed table", () => {
    expect(validateOwnership(OWNERSHIP, repoRoot)).toEqual([]);
  });

  test("rejects an owner path that does not exist", () => {
    expect(
      validateOwnership(
        [entry({ owner: ["scripts/not-a-module.ts"] })],
        repoRoot,
      ),
    ).toEqual(["example: owner path does not exist: scripts/not-a-module.ts"]);
  });

  test("rejects an allowed path that does not exist", () => {
    const problems = validateOwnership(
      [
        entry({
          enforcement: {
            kind: "import",
            specifiers: ["@/api/lib/redis-client"],
            allowed: [{ path: "scripts/not-a-caller.ts", reason: "example" }],
          },
        }),
      ],
      repoRoot,
    );
    expect(problems).toEqual([
      "example: allowed path does not exist: scripts/not-a-caller.ts",
    ]);
  });

  test("rejects a duplicate id", () => {
    expect(validateOwnership([entry({}), entry({})], repoRoot)).toEqual([
      "duplicate ownership id: example",
    ]);
  });
});

describe("cloud model availability ownership", () => {
  const boundary = OWNERSHIP.find(
    ({ id }) => id === "cloud-model-availability",
  );
  if (boundary?.enforcement.kind !== "import") {
    throw new TypeError("The cloud model check must be import-confined");
  }
  // Every line, as once the dated rollout ends.
  const { rollout: _rollout, ...enforcement } = boundary.enforcement;
  const ruleOptions = { entries: [{ ...boundary, enforcement }] };
  const source =
    'import { requireTanStackAIAvailableForTask } from "@/api/lib/tanstack-ai-models";';

  test("rejects a handler that refuses on the cloud alone", async () => {
    expect(
      await lintSingleRule("confine-owner", source, {
        ruleOptions,
        sourcePath: "apps/api/src/handlers/time-entries/polish-narrative.ts",
      }),
    ).toEqual([1]);
  });

  test("admits the place decision and the listed cloud-only callers", async () => {
    for (const sourcePath of [
      ...boundary.owner,
      ...enforcement.allowed.map((allowed) => allowed.path),
    ]) {
      expect({
        sourcePath,
        lines: await lintSingleRule("confine-owner", source, {
          ruleOptions,
          sourcePath,
        }),
      }).toEqual({ sourcePath, lines: [] });
    }
  });
});

describe("chat page tools ownership", () => {
  const boundary = OWNERSHIP.find(({ id }) => id === "chat-page-tools");
  if (
    boundary?.enforcement.kind !== "import" ||
    boundary.enforcement.names === undefined
  ) {
    throw new TypeError("The page tools' schemas must be import-confined");
  }
  const { names } = boundary.enforcement;
  // Every line, as once the dated rollout ends.
  const { rollout: _rollout, ...enforcement } = boundary.enforcement;
  const ruleOptions = { entries: [{ ...boundary, enforcement }] };

  test.each([
    [
      "the server",
      "@stll/api-contract/browser-control",
      "apps/api/src/handlers/chat/tools/browser-control-tool.ts",
    ],
    [
      "the page",
      "@stll/api-contract/browser-control",
      "apps/web/src/features/chat/browser-control/browser-client-tool.ts",
    ],
    [
      "another contract module",
      "./browser-control",
      "packages/api-contract/src/browser-tool-schema.ts",
    ],
  ])(
    "rejects a second definition in %s",
    async (_place, specifier, sourcePath) => {
      for (const name of names) {
        expect(
          await lintSingleRule(
            "confine-owner",
            `import { ${name} } from "${specifier}";`,
            // A relative import is resolved from the file it is in.
            { cwd: "scratch", ruleOptions, sourcePath },
          ),
        ).toEqual([1]);
      }
    },
  );

  test("admits the definition and the listed tests", async () => {
    for (const sourcePath of [
      ...boundary.owner,
      ...enforcement.allowed.map((allowed) => allowed.path),
    ]) {
      expect(
        await lintSingleRule(
          "confine-owner",
          'import { browserControlCommandSchema } from "@stll/api-contract/browser-control";',
          { cwd: "scratch", ruleOptions, sourcePath },
        ),
      ).toEqual([]);
    }
  });
});

describe("web AI availability ownership", () => {
  // Every line, as once the dated rollout ends.
  const entries = OWNERSHIP.flatMap((boundary) => {
    if (
      boundary.id !== "web-ai-availability" &&
      boundary.id !== "web-ai-availability-endpoint"
    ) {
      return [];
    }
    if (
      boundary.enforcement.kind !== "import" &&
      boundary.enforcement.kind !== "literal-pattern"
    ) {
      return [];
    }
    const { rollout: _rollout, ...enforcement } = boundary.enforcement;
    return [{ ...boundary, enforcement }];
  });
  const lint = async (source: string, sourcePath: string) =>
    await lintSingleRule("confine-owner", source, {
      // An `@/` import is resolved from the app its file is in.
      cwd: "scratch",
      ruleOptions: { entries },
      sourcePath,
    });

  test.each([
    [
      "the query",
      'import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";',
    ],
    [
      "the cached answer",
      'import { aiConfigKeys } from "@/lib/organization/ai-config-queries";',
    ],
    [
      "the endpoint",
      'api["organization-settings"]["ai-availability"].get({ fetch: { signal } });',
    ],
    [
      "the query's key",
      'queryClient.getQueryData(["organization-ai-availability", organizationId, userId]);',
    ],
    [
      "the path",
      'fetch(apiUrl + "/v1/organization-settings/ai-availability");',
    ],
  ])("rejects a control that reads %s itself", async (_way, source) => {
    expect(
      await lint(source, "apps/web/src/components/search-dialog.tsx"),
    ).toEqual([1]);
  });

  test("admits the owners and the listed readers", async () => {
    for (const { enforcement, owner } of entries) {
      const source =
        enforcement.kind === "import"
          ? 'import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";'
          : 'api["organization-settings"]["ai-availability"].get();';
      for (const sourcePath of [
        ...owner,
        ...enforcement.allowed.map((allowed) => allowed.path),
      ]) {
        expect({
          sourcePath,
          lines: await lint(source, sourcePath),
        }).toEqual({ sourcePath, lines: [] });
      }
    }
  });
});

describe("AI config decrypt ownership", () => {
  const boundary = OWNERSHIP.find(({ id }) => id === "ai-config-decrypt");
  const ruleOptions = { entries: [boundary] };

  test.each([
    [
      "a non-allowlisted importer",
      'import { decryptAIConfig } from "@/api/lib/ai-config-crypto";',
    ],
    ["an export-all barrel", 'export * from "@/api/lib/ai-config-crypto";'],
    [
      "a local import-then-export barrel",
      'import { decryptAIConfig } from "@/api/lib/ai-config-crypto"; export { decryptAIConfig };',
    ],
  ])("rejects %s", async (_label, source) => {
    expect(
      await lintSingleRule("confine-owner", source, {
        ruleOptions,
        sourcePath: "apps/api/src/lib/unapproved-ai-config-reader.ts",
      }),
    ).toEqual([1]);
  });

  test("admits every explicitly allowlisted importer", async () => {
    if (boundary?.enforcement.kind !== "import") {
      throw new TypeError("AI config decryption must be import-confined");
    }
    const source =
      'import { decryptAIConfig } from "@/api/lib/ai-config-crypto";';
    for (const { path: sourcePath } of boundary.enforcement.allowed) {
      expect(
        await lintSingleRule("confine-owner", source, {
          ruleOptions,
          sourcePath,
        }),
      ).toEqual([]);
    }
  });
});

// Sampled from the storage link routes: a handler that signs a link itself
// skips the audit row `auditedDownloadLink` records.
describe("audited download grant ownership", () => {
  const boundary = OWNERSHIP.find(({ id }) => id === "audited-download-grant");
  const ruleOptions = { entries: [boundary] };

  test.each([
    [
      "the link signer",
      'import { issueDownloadLink } from "@/api/lib/s3-presign";',
    ],
    [
      "the URL signer",
      'import { presignDownloadUrl } from "@/api/lib/s3-presign";',
    ],
  ])("refuses a handler importing %s", async (_label, source) => {
    expect(
      await lintSingleRule("confine-owner", source, {
        ruleOptions,
        sourcePath: "apps/api/src/handlers/user-files/read-content.ts",
      }),
    ).toEqual([1]);
  });

  test("admits the audited owner", async () => {
    expect(
      await lintSingleRule(
        "confine-owner",
        'import { issueDownloadLink } from "@/api/lib/s3-presign";',
        { ruleOptions, sourcePath: "apps/api/src/lib/audited-download.ts" },
      ),
    ).toEqual([]);
  });
});

test("the run actor allowlist names exactly the member-run modules", () => {
  const row = OWNERSHIP.find(({ id }) => id === "member-run-actor");
  const allowed =
    row?.enforcement.kind === "import"
      ? row.enforcement.allowed.map(({ path: allowedPath }) => allowedPath)
      : [];
  // One module can host several queues (workflow and workflow-flex).
  const memberRunModules: string[] = [
    ...new Set(
      [...MEMBER_RUN_QUEUES, ...MEMBER_RUN_SCHEDULER_TASKS].map(
        ({ module }) => module,
      ),
    ),
  ];
  expect(allowed).toEqual(memberRunModules);
});

// The declaration an `export` or `export default` statement exports.
const exportedDeclaration = (statement: Statement) => {
  if (
    statement.type === "ExportNamedDeclaration" ||
    statement.type === "ExportDefaultDeclaration"
  ) {
    return statement.declaration ?? undefined;
  }
  return undefined;
};

describe("stored-reader ownership coverage", () => {
  for (const id of ["stored-file-read", "stored-tenant-file-read"]) {
    test(`${id} covers every exported stored-reader primitive`, () => {
      const enforcement = OWNERSHIP.find(
        (candidate) => candidate.id === id,
      )?.enforcement;
      if (enforcement?.kind !== "import") {
        throw new TypeError("Stored-reader ownership must confine imports.");
      }
      const names: readonly string[] | undefined =
        "names" in enforcement ? enforcement.names : undefined;
      const specifier = enforcement.specifiers.at(0);
      if (specifier === undefined) {
        throw new TypeError(
          "Stored-reader ownership must name its source module.",
        );
      }
      const filename = `${specifier.replace("@/api/", "apps/api/src/")}.ts`;
      const { program } = parseSource(
        filename,
        readFileSync(
          new URL(filename, new URL("../", import.meta.url)),
          "utf-8",
        ),
      );
      const exportedNames: string[] = [];
      for (const statement of program.body) {
        if (
          statement.type === "ExportNamedDeclaration" &&
          statement.declaration === null
        ) {
          exportedNames.push(
            ...statement.specifiers.map(({ exported }) =>
              exported.type === "Literal" ? exported.value : exported.name,
            ),
          );
          continue;
        }
        const declaration = exportedDeclaration(statement);
        if (declaration?.type === "VariableDeclaration") {
          for (const declarator of declaration.declarations) {
            if (declarator.id.type === "Identifier") {
              exportedNames.push(declarator.id.name);
            }
          }
          continue;
        }
        if (
          (declaration?.type === "FunctionDeclaration" ||
            declaration?.type === "TSDeclareFunction") &&
          declaration.id !== null
        ) {
          exportedNames.push(declaration.id.name);
        }
      }
      expect(names?.toSorted()).toEqual(
        exportedNames
          .filter((name) =>
            /^(?:openTenantS3ObjectStream|readTenantS3ArrayBuffer|getS3ObjectWithSignal|readS3Object\w*|readS3ArrayBuffer)$/u.test(
              name,
            ),
          )
          .toSorted(),
      );
    });
  }
});

// Every export of the chat runtime that starts a `chat()` run, found from the
// source: a new raw run form joins the confined names or this fails.
const chatRunExports = (sourceText: string): string[] => {
  const { program } = parseSource("tanstack-chat-runtime.ts", sourceText);
  const callsChat = (root: Node): boolean => {
    let found = false;
    walk(root, (node) => {
      if (found) {
        return "skip-children";
      }
      found =
        node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === "chat";
      return undefined;
    });
    return found;
  };
  const names: string[] = [];
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : null;
    if (declaration?.type !== "VariableDeclaration") {
      continue;
    }
    for (const declarator of declaration.declarations) {
      if (
        declarator.id.type === "Identifier" &&
        declarator.init !== null &&
        callsChat(declarator.init)
      ) {
        names.push(declarator.id.name);
      }
    }
  }
  return names.toSorted();
};

describe("model-run-failure-projection coverage", () => {
  const enforcement = OWNERSHIP.find(
    (candidate) => candidate.id === "model-run-failure-projection",
  )?.enforcement;

  test("confines every chat runtime export that starts a run", () => {
    if (enforcement?.kind !== "import") {
      throw new TypeError("Raw model runs must be confined by import.");
    }
    const names: readonly string[] | undefined =
      "names" in enforcement ? enforcement.names : undefined;
    expect(names?.toSorted()).toEqual(
      chatRunExports(
        readFileSync(
          new URL(
            "apps/api/src/lib/chat/tanstack-chat-runtime.ts",
            new URL("../", import.meta.url),
          ),
          "utf-8",
        ),
      ),
    );
  });

  test("finds a new run form, so an unconfined one fails the check above", () => {
    expect(
      chatRunExports(
        [
          'import { chat } from "@tanstack/ai";',
          "export const runA = (options) => chat(options);",
          "export const runB = async (options) => await chat({ ...options, stream: true });",
          "export const readerOnly = (chunk) => chunk.type;",
          "const internalRun = (options) => chat(options);",
        ].join("\n"),
      ),
    ).toEqual(["runA", "runB"]);
  });
});

const RENEWAL_OWNER = "apps/api/src/lib/business-registries/desktop/renewal.ts";
const RENEWAL_SPECIFIER = "@/api/lib/business-registries/desktop/renewal";
const RENEWAL_OPERATIONS = [
  "probeDesktopCredential",
  "renewDesktopCredential",
  "verifyDesktopCredentialKey",
] as const;

const renewalDoor = () => {
  const door = ROOT_CONNECTION_DOORS.find(
    ({ id }) => id === "desktop-account-renewal",
  );
  const enforcement = door?.enforcement;
  if (!door || enforcement?.kind !== "import") {
    throw new TypeError(
      "Desktop renewal must be an import-confined root connection door",
    );
  }
  return { ...door, enforcement };
};

const assertRenewalExports = (text: string) => {
  const { program } = parseSource(RENEWAL_OWNER, text);
  const names: string[] = [];
  for (const statement of program.body) {
    if (
      (statement.type === "ExportNamedDeclaration" &&
        statement.declaration === null) ||
      statement.type === "ExportAllDeclaration" ||
      statement.type === "TSExportAssignment" ||
      (statement.type === "ExportDefaultDeclaration" &&
        statement.declaration.type !== "FunctionDeclaration" &&
        statement.declaration.type !== "ClassDeclaration" &&
        statement.declaration.type !== "TSInterfaceDeclaration")
    ) {
      throw new TypeError(
        "Renewal cannot re-export a root handle or another module",
      );
    }
    const declaration = exportedDeclaration(statement);
    if (declaration === undefined) {
      continue;
    }
    if (
      (declaration.type === "FunctionDeclaration" ||
        declaration.type === "TSDeclareFunction") &&
      declaration.id !== null
    ) {
      names.push(declaration.id.name);
      continue;
    }
    if (declaration.type !== "VariableDeclaration") {
      throw new TypeError("Renewal exports only its bounded operations");
    }
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier") {
        throw new TypeError(
          "Renewal exports must have explicit operation names",
        );
      }
      names.push(declarator.id.name);
    }
  }
  if (names.toSorted().join(",") !== RENEWAL_OPERATIONS.join(",")) {
    throw new TypeError(
      `Renewal exports only ${RENEWAL_OPERATIONS.join(", ")}`,
    );
  }
};

const assertRenewalDatabaseBoundary = (text: string) => {
  const { program } = parseSource(RENEWAL_OWNER, text);
  const tables = new Set<string>();
  let updates = 0;
  walk(program, (node) => {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier"
    ) {
      const method = node.callee.property.name;
      const receiver = node.callee.object;
      if (
        receiver.type === "Identifier" &&
        receiver.name === "tx" &&
        method !== "select" &&
        method !== "update"
      ) {
        throw new TypeError(
          "Renewal transactions only select or CAS-update credentials",
        );
      }
      // Deadline parsing is a clock read, not a table access.
      const isInstantParse =
        method === "from" &&
        text.slice(receiver.start, receiver.end) === "Temporal.Instant";
      if ((method === "from" && !isInstantParse) || method === "update") {
        const table = node.arguments.at(0);
        if (
          table?.type !== "Identifier" ||
          (table.name !== "apikey" && table.name !== "member")
        ) {
          throw new TypeError(
            "Renewal database access is bounded to credential and membership rows",
          );
        }
        tables.add(table.name);
        if (method === "update") {
          if (table.name !== "apikey") {
            throw new TypeError("Renewal may only update the credential");
          }
          updates += 1;
        }
      }
    }
  });
  if (updates !== 1 || tables.size !== 2) {
    throw new TypeError(
      "Renewal must retain its membership read and single credential CAS",
    );
  }
};

describe("desktop renewal root connection door", () => {
  test("confines the exact owner and specifier to explicit authorized callers", () => {
    const door = renewalDoor();
    expect(door.owner).toEqual([RENEWAL_OWNER]);
    expect(door.enforcement.specifiers).toEqual([RENEWAL_SPECIFIER]);
    expect("names" in door.enforcement).toBe(false);
    expect(door.enforcement.allowed.map((caller) => caller.path)).toEqual([
      "apps/api/src/lib/business-registries/desktop/auth.ts",
      "apps/api/src/handlers/desktop-registry/renew.ts",
      "apps/api/src/lib/business-registries/desktop/renewal.postgres.test.ts",
    ]);
    expect(OWNERSHIP.filter(({ id }) => id === door.id)).toEqual([door]);
  });

  test("the real confinement rule rejects sibling and wildcard escape routes", async () => {
    const door = renewalDoor();
    const source = [
      `import { renewDesktopCredential } from "${RENEWAL_SPECIFIER}";`,
      `import * as renewal from "${RENEWAL_SPECIFIER}";`,
      `export * from "${RENEWAL_SPECIFIER}";`,
      `const renewalModule = await import("${RENEWAL_SPECIFIER}");`,
      'import { probeDesktopCredential } from "./renewal";',
    ].join("\n");
    // The lint harness writes outside the repository. Include the fixture's
    // absolute owner module so relative imports resolve like repository files.
    const ruleOptionsForRoot = (root: string) => ({
      entries: [
        {
          ...door,
          enforcement: {
            ...door.enforcement,
            specifiers: [RENEWAL_SPECIFIER, `${root}/${RENEWAL_OWNER}`],
          },
        },
      ],
    });
    for (const sourcePath of [
      door.owner.at(0),
      ...door.enforcement.allowed.map((caller) => caller.path),
    ]) {
      if (!sourcePath) {
        throw new TypeError("Renewal owner must exist");
      }
      expect(
        await lintSingleRule("confine-owner", source, {
          ruleOptionsForRoot,
          sourcePath,
        }),
      ).toEqual([]);
    }
    expect(
      await lintSingleRule("confine-owner", source, {
        ruleOptionsForRoot,
        sourcePath:
          "apps/api/src/lib/business-registries/desktop/unapproved-renewal.ts",
      }),
    ).toEqual([1, 2, 3, 4, 5]);
  }, 60_000);

  test("exposes bounded check, renewal and probe operations without exposing the root connection", () => {
    const source = readFileSync(
      new URL(RENEWAL_OWNER, new URL("../", import.meta.url)),
      "utf-8",
    );
    assertRenewalExports(source);
    assertRenewalDatabaseBoundary(source);
    for (const mutation of [
      source.replace(".update(apikey)", ".update(member)"),
      `${source}\nconst escaped = tx.execute("select 1");`,
      source.replace(".from(member)", ".from(user)"),
    ]) {
      expect(() => assertRenewalDatabaseBoundary(mutation)).toThrow(TypeError);
    }
    for (const mutation of [
      `${source}\nexport { rootDb };`,
      `${source}\nexport * from "@/api/db/root";`,
      `${source}\nexport const rootHandle = rootDb;`,
      `${source}\nexport const unrestrictedTransaction = () => rootDb;`,
    ]) {
      expect(() => assertRenewalExports(mutation)).toThrow(TypeError);
    }
  });
});

describe("desktop proof replay ownership", () => {
  const proofOwner =
    "apps/api/src/lib/business-registries/desktop/proof-store.ts";
  const proofSpecifier = "@/api/lib/business-registries/desktop/proof-store";
  const proofDoor = () => {
    const door = ROOT_CONNECTION_DOORS.find(
      ({ id }) => id === "desktop-device-proof-replay",
    );
    const enforcement = door?.enforcement;
    if (!door || enforcement?.kind !== "import") {
      throw new TypeError(
        "Desktop replay receipts require an import-confined owner",
      );
    }
    return { ...door, enforcement };
  };
  test("only the request, rotation and real database test owners can consume proof authority", async () => {
    const door = proofDoor();
    expect(door.owner).toEqual([proofOwner]);
    expect(door.enforcement.specifiers).toEqual([proofSpecifier]);
    expect("names" in door.enforcement).toBe(false);
    expect(OWNERSHIP.filter(({ id }) => id === door.id)).toEqual([door]);
    const source = `import { ConsumedDesktopDeviceProof } from "${proofSpecifier}";\nexport * from "${proofSpecifier}";\nconst store = await import("${proofSpecifier}");`;
    const ruleOptionsForRoot = () => ({ entries: [door] });
    for (const sourcePath of [
      proofOwner,
      ...door.enforcement.allowed.map((caller) => caller.path),
    ]) {
      expect(
        await lintSingleRule("confine-owner", source, {
          sourcePath,
          ruleOptionsForRoot,
        }),
      ).toEqual([]);
    }
    expect(
      await lintSingleRule("confine-owner", source, {
        sourcePath:
          "apps/api/src/handlers/desktop-registry/unapproved-proof-owner.ts",
        ruleOptionsForRoot,
      }),
    ).toEqual([1, 2, 3]);
  }, 60_000);
});

test("generated artefact provenance census stays within its transition list", async () => {
  const { checkArtefactProvenance } =
    await import("./generated-artefact-provenance");
  expect(checkArtefactProvenance({ root: repoRoot })).toEqual([]);
});

test("generated artefact provenance detector rejects new raw calls and writes", async () => {
  const { artefactProvenanceGuardSelfTest, inspectArtefactGenerators } =
    await import("./generated-artefact-provenance");
  expect(artefactProvenanceGuardSelfTest()).toBe(true);
  expect(
    inspectArtefactGenerators({
      file: "apps/api/src/unregistered.ts",
      source:
        'import { collectTanStackTextRun } from "@/api/lib/tanstack-ai-generate"; collectTanStackTextRun({});',
    }),
  ).toMatchObject({ modelImport: true, legacyCalls: 1 });
});

test("the provenance census sees every form of reaching generateArtefact", async () => {
  const { inspectArtefactGenerators } =
    await import("./generated-artefact-provenance.ts");
  const file = "apps/api/src/unregistered.ts";
  const module = "@/api/lib/ai-generation/provenance";
  for (const source of [
    `import * as provenance from "${module}"; provenance.generateArtefact({});`,
    `import * as provenance from "${module}"; provenance["generateArtefact"]({});`,
    `const provenance = await import("${module}"); provenance.generateArtefact({});`,
    `(await import("${module}")).generateArtefact({});`,
  ]) {
    expect(
      inspectArtefactGenerators({ file, source }).modelImport,
      source,
    ).toBe(true);
  }
  for (const source of [
    `import * as provenance from "${module}"; provenance.readProvenance({});`,
    `(await import("${module}")).readProvenance({});`,
  ]) {
    expect(
      inspectArtefactGenerators({ file, source }).modelImport,
      source,
    ).toBe(false);
  }
});

test("the provenance census reports an assignment to the provenance property", async () => {
  const { inspectArtefactGenerators } =
    await import("./generated-artefact-provenance.ts");
  const file = "apps/api/src/unregistered.ts";
  for (const source of [
    "row.generationProvenance = origin;",
    'row["generationProvenance"] = origin;',
  ]) {
    expect(inspectArtefactGenerators({ file, source }).writes, source).toEqual([
      1,
    ]);
  }
  expect(
    inspectArtefactGenerators({
      file: "apps/api/src/lib/ai-generation/provenance.ts",
      source: "row.generationProvenance = origin;",
    }).writes,
  ).toEqual([]);
});

test("a wildcard re-export from a model boundary cannot match the registry", async () => {
  const { exportedModelOperations } =
    await import("./generated-artefact-provenance.ts");
  const file = "apps/api/src/lib/tanstack-ai-generate.ts";
  expect(
    exportedModelOperations({ file, source: 'export * from "./provider";' }),
  ).toEqual(['export *: export * from "./provider";']);
  expect(
    exportedModelOperations({
      file,
      source: 'export * as p from "./provider";',
    }),
  ).toEqual(['export *: export * as p from "./provider";']);
  expect(
    exportedModelOperations({
      file,
      source: 'export type * from "./provider";',
    }),
  ).toEqual([]);
  expect(
    exportedModelOperations({
      file,
      source: "export const generateText = () => {};",
    }),
  ).toEqual(["generateText"]);
});

test("generated artefact provenance counts every dynamic-import invocation", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const module = '"@/api/lib/tanstack-ai-generate"';
  for (const source of [
    `const m = await import(${module}); m.collectTanStackTextRun({}); m.collectTanStackTextRun({});`,
    `const m = await import(${module}); const copy = m; const run = copy.collectTanStackTextRun; run({}); run({});`,
    `const pending = import(${module}); pending.then(m => { m.collectTanStackTextRun({}); m.collectTanStackTextRun({}); });`,
    `const { collectTanStackTextRun: run } = await import(${module}); run({}); run({});`,
    `import(${module}).then(m => { m.collectTanStackTextRun({}); m.collectTanStackTextRun({}); });`,
    `import(${module}).then(({ collectTanStackTextRun: run }) => { run({}); run({}); });`,
  ]) {
    const scanned = inspectArtefactGenerators({ file, source });
    expect(scanned).toMatchObject({
      modelImport: true,
      legacyCalls: 2,
      escapes: [],
    });
    expect(
      assessArtefactGenerator({ file, scanned, ledger: { [file]: 1 } }),
    ).toContain(
      `${file}: raw generation count 2; migrate through generateArtefact and shrink the transition list`,
    );
  }
});

test("generated artefact provenance resolves model receivers through expression wrappers", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const module = '"@/api/lib/tanstack-ai-generate"';
  for (const { prefix, receiver } of [
    { prefix: "export {};", receiver: `await import(${module})` },
    { prefix: `import * as m from ${module};`, receiver: "m" },
  ]) {
    for (const expression of [
      receiver,
      `(${receiver})`,
      `(${receiver}) as M`,
      `(${receiver}) satisfies M`,
      `(${receiver})!`,
      `await (${receiver})`,
    ]) {
      for (const use of [
        `(${expression}).collectTanStackTextRun({});`,
        `(${expression})["collectTanStackTextRun"]({});`,
        `const alias = (${expression}); alias.collectTanStackTextRun({});`,
        `const { collectTanStackTextRun: fn } = (${expression}); fn({});`,
      ]) {
        const source = `${prefix} ${use}`;
        const scanned = inspectArtefactGenerators({ file, source });
        expect(scanned, source).toMatchObject({
          modelImport: true,
          legacyCalls: 1,
          escapes: [],
        });
        expect(
          assessArtefactGenerator({ file, scanned, ledger: {} }),
          source,
        ).toContain(
          `${file}: raw generation count 1; migrate through generateArtefact and shrink the transition list`,
        );
      }
    }
  }
});

test("generated artefact provenance counts assignment aliases against the transition allowance", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const imported =
    'import { collectTanStackTextRun as raw } from "@/api/lib/tanstack-ai-generate";';
  for (const alias of [
    "let run; run = raw; run({});",
    "let run; let next; next = run; run = raw; next({});",
    "let run; run = (raw); run({});",
  ]) {
    const source = `${imported} raw({}); ${alias}`;
    const scanned = inspectArtefactGenerators({ file, source });
    expect(scanned, source).toMatchObject({ legacyCalls: 2, escapes: [] });
    expect(
      assessArtefactGenerator({ file, scanned, ledger: { [file]: 1 } }),
      source,
    ).toEqual([
      `${file}: raw generation count 2; migrate through generateArtefact and shrink the transition list`,
    ]);
  }
});

test("generated artefact provenance rejects operation references that escape the census", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const imported =
    'import { collectTanStackTextRun as raw } from "@/api/lib/tanstack-ai-generate";';
  for (const use of [
    "consume(raw);",
    "const holder = { run: raw };",
    "const holder = { raw };",
    "function expose() { return raw; }",
    "const holder = [raw];",
    "const holder = { ...raw };",
    "export { raw };",
    "export default raw;",
    "export const exposed = raw;",
    "const expose = () => raw;",
    "raw.bind(null);",
    "raw.call(null, {});",
    "holder.run = raw;",
    'holder["run"] = raw;',
    "let run; run = raw; consume(run);",
    "const run = raw; const holder = { run };",
  ]) {
    const source = `${imported}\n${use}`;
    const scanned = inspectArtefactGenerators({ file, source });
    expect(
      assessArtefactGenerator({ file, scanned, ledger: {} }),
      source,
    ).toContain(
      `${file}:2: model operation reference escapes the provenance census`,
    );
  }
});

test("generated artefact provenance follows namespace assignment aliases and ignores type-only references", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const module = '"@/api/lib/tanstack-ai-generate"';
  for (const source of [
    `let m; m = await import(${module}); m.collectTanStackTextRun({});`,
    `let m; m = await import(${module}); const { collectTanStackTextRun: run } = m; run({});`,
    `import * as m from ${module}; let copy; copy = m; copy.collectTanStackTextRun({});`,
    `import { collectTanStackTextRun as raw } from ${module}; type Run = typeof raw; raw({});`,
    `import * as m from ${module}; type Module = typeof m; m.collectTanStackTextRun({});`,
  ]) {
    const scanned = inspectArtefactGenerators({ file, source });
    expect(scanned, source).toMatchObject({
      modelImport: true,
      legacyCalls: 1,
      escapes: [],
    });
    expect(
      assessArtefactGenerator({ file, scanned, ledger: { [file]: 1 } }),
      source,
    ).toEqual([]);
  }
});

test("generated artefact provenance rejects module reexports and unresolved computed bindings", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const module = '"@/api/lib/tanstack-ai-generate"';
  for (const source of [
    `export {};\nexport { collectTanStackTextRun } from ${module};`,
    `export {};\nexport * from ${module};`,
    `export {};\nconst { [key]: run } = await import(${module}); run({});`,
  ]) {
    expect(
      assessArtefactGenerator({
        file,
        scanned: inspectArtefactGenerators({ file, source }),
        ledger: {},
      }),
      source,
    ).toContain(
      `${file}:2: model operation reference escapes the provenance census`,
    );
  }
});

test("generated artefact provenance reserves every object property for its exact owner", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const owner = "apps/api/src/lib/ai-generation/provenance.ts";
  const sibling = "apps/api/src/lib/ai-generation/provenance-reader.ts";
  for (const property of [
    "const row = { generationProvenance: value };",
    "const generationProvenance = value; const row = { generationProvenance };",
    'const row = { ["generationProvenance"]: value };',
    "const row = { generationProvenance: table.generationProvenance };",
    "const row = [{ nested: { generationProvenance: value } }];",
    'import { projectThreadArtefactProvenance } from "@/api/lib/ai-generation/provenance"; projectThreadArtefactProvenance({ generationProvenance: value });',
  ]) {
    const source = `export {};\n${property}`;
    expect(
      assessArtefactGenerator({
        file: sibling,
        scanned: inspectArtefactGenerators({ file: sibling, source }),
        ledger: {},
      }),
      source,
    ).toEqual([`${sibling}:2: provenance writes belong to the artefact owner`]);
    expect(
      assessArtefactGenerator({
        file: owner,
        scanned: inspectArtefactGenerators({ file: owner, source }),
        ledger: {},
      }),
      source,
    ).toEqual([]);
  }
});

test("generated artefact provenance declares exactly its module and table property owners", async () => {
  const { PROVENANCE_PROPERTY_OWNERS } =
    await import("./generated-artefact-provenance");
  expect(PROVENANCE_PROPERTY_OWNERS).toEqual([
    {
      type: "module",
      file: "apps/api/src/lib/ai-generation/provenance.ts",
      reason: expect.stringMatching(/\S/u),
    },
    {
      type: "module",
      file: "apps/api/src/lib/chat/artefact-provenance.ts",
      reason: expect.stringMatching(/\S/u),
    },
    {
      type: "table-definition",
      file: "apps/api/src/db/schema/chat.ts",
      table: "chat_threads",
      binding: "chatThreads",
      reason: expect.stringMatching(/\S/u),
    },
  ]);
});

test("generated artefact provenance permits only the direct chatThreads schema property", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/db/schema/chat.ts";
  const definition =
    'export const chatThreads = pgTable("chat_threads", { generationProvenance: jsonb("generation_provenance") });';
  expect(
    assessArtefactGenerator({
      file,
      scanned: inspectArtefactGenerators({ file, source: definition }),
      ledger: {},
    }),
  ).toEqual([]);
  for (const source of [
    `${definition}\nconst extra = { generationProvenance: value };`,
    'export {};\nfunction local() { const chatThreads = pgTable("chat_threads", { generationProvenance: value }); }',
    'export {};\nexport const chatThreads = pgTable("other_table", { generationProvenance: value });',
    'export {};\nexport const other = pgTable("chat_threads", { generationProvenance: value });',
    'export {};\nexport const chatThreads = pgTable("chat_threads", { nested: { generationProvenance: value } });',
  ]) {
    expect(
      assessArtefactGenerator({
        file,
        scanned: inspectArtefactGenerators({ file, source }),
        ledger: {},
      }),
      source,
    ).toEqual([`${file}:2: provenance writes belong to the artefact owner`]);
  }
});

test("generated artefact provenance enumerates value export names and ignores type exports", async () => {
  const { exportedModelOperations } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/lib/tanstack-ai-generate.ts";
  for (const source of [
    "const invoke = () => {}; export { invoke as generateAliased };",
    'export { invoke as generateAliased } from "./provider";',
    'export { type Definition as generateTypeOnly, invoke as generateAliased } from "./provider";',
    'export type { Definition as generateTypeOnly } from "./provider"; const invoke = () => {}; export { invoke as generateAliased };',
  ]) {
    expect(exportedModelOperations({ file, source }), source).toEqual([
      "generateAliased",
    ]);
  }
});

test("generated artefact provenance conservatively counts local bindings with tracked names", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const imported =
    'import { collectTanStackTextRun as raw } from "@/api/lib/tanstack-ai-generate";';
  for (const use of [
    "function invoke(raw) { raw({}); }",
    "const invoke = (raw) => raw({});",
    "{ const raw = unrelated; raw({}); }",
    "try {} catch (raw) { raw({}); }",
    "const run = raw; function invoke(run) { run({}); }",
    "const run = raw; { const run = unrelated; run({}); }",
  ]) {
    const source = `${imported}\n${use}`;
    const scanned = inspectArtefactGenerators({ file, source });
    expect(scanned, source).toMatchObject({ legacyCalls: 1, escapes: [] });
    expect(
      assessArtefactGenerator({ file, scanned, ledger: { [file]: 1 } }),
      source,
    ).toEqual([]);
  }
});

test("generated artefact provenance conservatively counts matching members without receiver dataflow", async () => {
  const { inspectArtefactGenerators, assessArtefactGenerator } =
    await import("./generated-artefact-provenance");
  const file = "apps/api/src/handlers/chat/generate-thread-title.ts";
  const source =
    'import { collectTanStackTextRun as raw } from "@/api/lib/tanstack-ai-generate"; const unrelated = { raw: () => {} }; unrelated.raw({});';
  const scanned = inspectArtefactGenerators({ file, source });
  expect(scanned).toMatchObject({ legacyCalls: 1, escapes: [] });
  expect(assessArtefactGenerator({ file, scanned, ledger: {} })).toEqual([
    `${file}: raw generation count 1; migrate through generateArtefact and shrink the transition list`,
  ]);
});

test("generated artefact provenance rejects new consumers and transition growth in a real diff", async () => {
  const { checkArtefactProvenance } =
    await import("./generated-artefact-provenance");
  const { MODEL_OPERATION_BOUNDARIES, MODEL_OPERATION_MODULES } =
    await import("../apps/api/src/lib/ai-generation/model-operation-registry");
  withDirectory((root) => {
    const write = (file: string, source: string) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), source);
    };
    const ledger = "scripts/generated-artefact-provenance-transition.json";
    write(ledger, "{}");
    const facade = "apps/api/src/lib/tanstack-ai-generate.ts";
    write(
      facade,
      MODEL_OPERATION_BOUNDARIES.facade
        .map((name) => `export const ${name} = () => {};`)
        .join("\n"),
    );
    write(
      "apps/api/src/lib/chat/tanstack-chat-runtime.ts",
      MODEL_OPERATION_BOUNDARIES.runtime
        .map((name) => `export const ${name} = () => {};`)
        .join("\n"),
    );
    run(root, ["git", "init", "--quiet"]);
    run(root, ["git", "add", "."]);
    run(root, [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      "base",
    ]);
    const check = () => checkArtefactProvenance({ root, base: "HEAD" });
    expect(check()).toEqual([]);
    const unknown = "apps/api/src/unregistered.ts";
    for (const source of [
      'import { generateArtefact } from "@/api/lib/ai-generation/provenance"; generateArtefact({ generator: "example", sources: { decisionIds: [], inputs: [] }, generate: () => "text" });',
      'import * as p from "@/api/lib/ai-generation/provenance"; p.generateArtefact({ generator: "example", sources: { decisionIds: [], inputs: [] }, generate: () => "text" });',
    ]) {
      write(unknown, source);
      expect(
        check().some((error) => error.includes("unregistered model generator")),
      ).toBe(true);
    }
    rmSync(path.join(root, unknown));
    const known = MODEL_OPERATION_MODULES[0];
    write(
      known,
      'import { collectTanStackTextRun } from "@/api/lib/tanstack-ai-generate"; collectTanStackTextRun({});',
    );
    expect(
      check().some((error) => error.includes("raw generation count 1")),
    ).toBe(true);
    write(ledger, JSON.stringify({ [known]: 1 }));
    expect(check().some((error) => error.includes("may only shrink"))).toBe(
      true,
    );
    rmSync(path.join(root, known));
    write(ledger, "{}");
    write(unknown, "db.update(table).set({ generationProvenance: {} });");
    expect(
      check().some((error) =>
        error.includes("writes belong to the artefact owner"),
      ),
    ).toBe(true);
    rmSync(path.join(root, unknown));
    write(
      facade,
      `${readFileSync(path.join(root, facade), "utf-8")}\nexport const generateUnregistered = () => {};\n`,
    );
    expect(
      check().some((error) =>
        error.includes("registry does not match generation exports"),
      ),
    ).toBe(true);
  });
});

describe("organization opaque slug alphabet ownership", () => {
  test("allows the alphabet in the owner and rejects it in a slug handler", async () => {
    const door = OWNERSHIP.find(({ id }) => id === "organization-opaque-slug");
    if (!door || door.enforcement.kind !== "literal-pattern") {
      throw new TypeError(
        "Opaque slug generation requires literal confinement",
      );
    }
    const source =
      'const OPAQUE_SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";';
    const ruleOptionsForRoot = () => ({ entries: [door] });

    expect(
      await lintSingleRule("confine-owner", source, {
        sourcePath: "packages/auth-model/src/contract.ts",
        ruleOptionsForRoot,
      }),
    ).toEqual([]);
    expect(
      await lintSingleRule("confine-owner", source, {
        sourcePath: "apps/api/src/handlers/organizations/slug/update.ts",
        ruleOptionsForRoot,
      }),
    ).toEqual([1]);
  });
});

describe("stored decision read-in-full ownership", () => {
  test("allows the trimmed-text whitespace in the owner and rejects it elsewhere, in any order", async () => {
    const door = OWNERSHIP.find(
      ({ id }) => id === "stored-decision-read-in-full",
    );
    if (!door || door.enforcement.kind !== "literal-pattern") {
      throw new TypeError(
        "The stored read-in-full predicate requires literal confinement",
      );
    }
    const whitespace = String.fromCodePoint(0x16_80, 0x20_00, 0x20_01, 0x20_02);
    const reordered = String.fromCodePoint(0x20_02, 0x20_01, 0x20_00, 0x16_80);
    const source = [
      `const trimmed = sql\`btrim(\${fulltext}, ' ${whitespace}') <> ''\`;`,
      `const reorderedTrim = sql\`btrim(\${fulltext}, '${reordered} ') <> ''\`;`,
    ].join("\n");
    const ruleOptionsForRoot = () => ({ entries: [door] });

    expect(
      await lintSingleRule("confine-owner", source, {
        sourcePath: "apps/api/src/lib/case-law/stored-payload.ts",
        ruleOptionsForRoot,
      }),
    ).toEqual([]);
    expect(
      await lintSingleRule("confine-owner", source, {
        sourcePath:
          "apps/api/src/handlers/case-law/ingestion/pipeline/document-canary.ts",
        ruleOptionsForRoot,
      }),
    ).toEqual([1, 2]);
  });
});

describe("MCP OAuth channel literal ownership", () => {
  test("allows channel literals in the owner and rejects them in unrelated web files", async () => {
    const door = OWNERSHIP.find(({ id }) => id === "mcp-oauth-channel");
    if (!door || door.enforcement.kind !== "literal-pattern") {
      throw new TypeError("MCP OAuth channel requires literal confinement");
    }
    expect(door.owner).toContain("apps/web/src/lib/mcp-oauth-channel.ts");
    const source = [
      'const channel = new BroadcastChannel("mcp-oauth");',
      'const messageType = "stll.mcp-oauth";',
      'const refresh = new BroadcastChannel("mcp-oauth-refresh");',
      'const refreshType = "stll.mcp-oauth-refresh";',
    ].join("\n");
    const ruleOptionsForRoot = () => ({ entries: [door] });

    expect(
      await lintSingleRule("confine-owner", source, {
        sourcePath: "apps/web/src/lib/mcp-oauth-channel.ts",
        ruleOptionsForRoot,
      }),
    ).toEqual([]);
    expect(
      await lintSingleRule("confine-owner", source, {
        sourcePath: "apps/web/src/lib/unrelated-channel.ts",
        ruleOptionsForRoot,
      }),
    ).toEqual([1, 2, 3, 4]);
  });
});

describe("unusable-answer verdict ownership", () => {
  const owner = "packages/legal-atlas/src/unusable-answer.ts";
  const specifier = "@stll/legal-atlas/unusable-answer";
  const verdictEntry = () => {
    const found = OWNERSHIP.find(({ id }) => id === "unusable-answer");
    const enforcement = found?.enforcement;
    if (!found || enforcement?.kind !== "import") {
      throw new TypeError("The unusable-answer mint must be import-confined");
    }
    return { ...found, enforcement };
  };

  // timeout: Each of seven checks starts oxlint on a fresh temporary tree.
  test("the real confinement rule rejects an outside import of the mint", async () => {
    const confined = verdictEntry();
    const source = [
      `import { unusableAnswerVerdict } from "${specifier}";`,
      `import * as verdicts from "${specifier}";`,
      `export * from "${specifier}";`,
      `const verdictModule = await import("${specifier}");`,
    ].join("\n");
    // The lint harness writes outside the repository: include the owner's
    // absolute path so a path import resolves like a repository file.
    const ruleOptionsForRoot = (root: string) => ({
      entries: [
        {
          ...confined,
          enforcement: {
            ...confined.enforcement,
            specifiers: [
              ...confined.enforcement.specifiers,
              `${root}/${owner}`,
            ],
          },
        },
      ],
    });
    for (const { path: sourcePath } of confined.enforcement.allowed) {
      expect(
        await lintSingleRule("confine-owner", source, {
          ruleOptionsForRoot,
          sourcePath,
        }),
      ).toEqual([]);
    }
    for (const sourcePath of [
      "apps/legal-atlas-runner/src/runners/cycle-progress.ts",
      "apps/api/src/handlers/case-law/ingestion/pipeline.ts",
      "packages/legal-atlas/src/provision-profile-checked.ts",
    ]) {
      expect(
        await lintSingleRule("confine-owner", source, {
          ruleOptionsForRoot,
          sourcePath,
        }),
      ).toEqual([1, 2, 3, 4]);
    }
  }, 60_000);
});

test.each([
  { id: "git-tracked-paths", capability: "inventories" },
  { id: "git-objects", capability: "object reads" },
])("shell Git $capability use the $id owner", ({ id }) => {
  const owner = OWNERSHIP.find((candidate) => candidate.id === id);
  if (owner?.enforcement.kind !== "literal-pattern") {
    throw new TypeError(`Missing ${id} ownership`);
  }
  const pattern = new RegExp(owner.enforcement.pattern, "u");
  const scripts = trackedPaths(repoRoot, {
    pathspecs: ["apps/*.sh", "packages/*.sh", "scripts/*.sh"],
  });
  expect(scripts).toContain("scripts/check-ai-skill-sync.sh");
  expect(
    scripts.filter((file) =>
      readFileSync(path.join(repoRoot, file), "utf-8")
        .split("\n")
        .some((line) => pattern.test(line)),
    ),
  ).toEqual([]);
});
