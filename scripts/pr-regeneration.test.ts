import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { GENERATORS } from "./generated-files";
import {
  assertGeneratedTree,
  assertOutputPaths,
  assertRequiredServices,
  PR_GENERATORS,
  regenerationTarget,
  selectedGenerator,
} from "./pr-regeneration";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const sha = "a".repeat(40);
const repository = "example/repository";
const branch = "feature/regeneration";
const pull = {
  number: 123,
  state: "open",
  head: { ref: branch, sha, repo: { full_name: repository } },
  base: { repo: { full_name: repository, default_branch: "main" } },
};
const target = {
  pullRequest: pull,
  number: "123",
  repository,
  ref: `refs/heads/${branch}`,
  runSha: sha,
};

describe("regeneration target", () => {
  test("binds an open same-repository PR to its dispatch branch and exact head", () => {
    expect(regenerationTarget(target)).toEqual({ head: sha, branch });
  });
  test("refuses forks before source execution", () => {
    expect(() =>
      regenerationTarget({
        ...target,
        pullRequest: {
          ...pull,
          head: { ...pull.head, repo: { full_name: "example/fork" } },
        },
      }),
    ).toThrow("Fork pull requests are not eligible");
  });
  test("refuses a main-ref dispatch even when a PR number is supplied", () => {
    expect(() =>
      regenerationTarget({ ...target, ref: "refs/heads/main" }),
    ).toThrow("Dispatch must run on the pull request branch");
  });
  test("refuses a newer PR head and a closed PR", () => {
    expect(() =>
      regenerationTarget({ ...target, runSha: "b".repeat(40) }),
    ).toThrow("Pull request head changed");
    expect(() =>
      regenerationTarget({
        ...target,
        pullRequest: { ...pull, state: "closed" },
      }),
    ).toThrow("Expected an open pull request");
  });
  test("refuses malformed PR numbers", () => {
    expect(() => regenerationTarget({ ...target, number: "123/path" })).toThrow(
      "Invalid pull request number",
    );
  });
});

const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "pr-regeneration-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, ...args], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "--quiet");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "README.md"), "fixture\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "fixture");
  const head = git("rev-parse", "HEAD");
  const write = (file: string, content = "{}\n") => {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  };
  return {
    root,
    head,
    git,
    write,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

describe("generator output boundary", () => {
  test("matches directory globs without admitting prefix siblings", () => {
    const directory = "apps/web/src/components/chat/__fixtures__";
    expect(() =>
      assertOutputPaths("chat-transcripts", [
        `${directory}/recorded-conversations/x.gen.json`,
      ]),
    ).not.toThrow();
    expect(() =>
      assertOutputPaths("chat-transcripts", [
        `${directory}/recorded-conversations-other/x.gen.json`,
      ]),
    ).toThrow(`${directory}/recorded-conversations-other/x.gen.json`);
    expect(() =>
      assertOutputPaths("chat-transcripts", [".github/workflows/x.yml"]),
    ).toThrow(".github/workflows/x.yml");
  });

  test("the re-stamp has no fixed outputs to admit", () => {
    expect(() =>
      assertOutputPaths("migration-restamp", [
        "apps/api/drizzle/x/migration.sql",
      ]),
    ).toThrow("migration-restamp has no fixed outputs");
  });

  test("exact outputs refuse sibling files", () => {
    expect(() =>
      assertOutputPaths("query-plan-contracts", [
        "apps/api/src/tests/query-plans/contracts.json.bak",
      ]),
    ).toThrow("contracts.json.bak");
  });

  test("registers only the supported generator IDs", () => {
    expect(Object.keys(PR_GENERATORS)).toEqual([
      "migration-restamp",
      "query-plan-contracts",
      "chat-transcripts",
    ]);
  });

  test("a generator the registry owns runs its write command on its outputs", () => {
    // The dispatch reads its allowlist from main's copy of this file alone, so
    // the registry entry is the owner and this copy must stay equal to it.
    const owned = Object.entries(PR_GENERATORS).flatMap(([id, definition]) => {
      const owner = GENERATORS.find((entry) => entry.id === id);
      // Only a generator with fixed outputs has a registry entry to match.
      return owner === undefined || definition.verify !== "outputs"
        ? []
        : [{ definition, owner }];
    });
    expect(owned.map(({ owner }) => owner.id)).toEqual(["chat-transcripts"]);
    for (const { definition, owner } of owned) {
      expect(owner.outputKind).toBe("committed");
      // Each registry entry is a literal tuple; compare them as plain lists.
      expect<readonly string[]>(definition.command).toEqual(owner.write);
      expect<readonly string[]>(definition.outputs).toEqual(owner.outputs);
      expect([...definition.prerequisites]).toEqual([]);
    }
  });

  test("recording outputs admit recordings and nothing beside or below them", () => {
    const directory =
      "apps/web/src/components/chat/__fixtures__/recorded-conversations";
    expect(() =>
      assertOutputPaths("chat-transcripts", [`${directory}/deny.gen.json`]),
    ).not.toThrow();
    for (const file of [
      `${directory}/deny.json`,
      `${directory}/nested/deny.gen.json`,
      `${directory}.gen.json`,
      "apps/web/src/components/chat/recorded-conversations.dom.test.tsx",
    ]) {
      expect(() => assertOutputPaths("chat-transcripts", [file])).toThrow(
        `Changes outside generator outputs: ${file}`,
      );
    }
  });

  test("output names are case-sensitive", () => {
    for (const file of [
      "apps/web/src/components/chat/__fixtures__/Recorded-Conversations/deny.gen.json",
      "apps/web/src/components/chat/__fixtures__/recorded-conversations/deny.GEN.JSON",
      "apps/web/src/components/chat/__fixtures__/recorded-conversations/deny.gen.JSON",
    ]) {
      expect(() => assertOutputPaths("chat-transcripts", [file])).toThrow(
        `Changes outside generator outputs: ${file}`,
      );
    }
  });

  const recordings =
    "apps/web/src/components/chat/__fixtures__/recorded-conversations";
  test.each([
    [
      "chat-transcripts",
      `${recordings}/../recorded-conversations/deny.gen.json`,
    ],
    ["chat-transcripts", `${recordings}/./deny.gen.json`],
    ["chat-transcripts", `${recordings}//deny.gen.json`],
    ["chat-transcripts", `${recordings}/.gen.json`],
    ["chat-transcripts", `${recordings}/.deny.gen.json`],
    ["chat-transcripts", `${recordings}/deny\n.gen.json`],
    ["chat-transcripts", `${recordings}/deny\\other.gen.json`],
    ["chat-transcripts", `/${recordings}/deny.gen.json`],
  ])("%s refuses the irregular path %j before matching", (id, file) => {
    expect(() => assertOutputPaths(id, [file])).toThrow(
      `Generated paths must be plain repository paths: ${JSON.stringify(file)}`,
    );
  });

  test("required services are checked against the actual job", () => {
    expect(() => assertRequiredServices([], null)).not.toThrow();
    expect(() =>
      assertRequiredServices(["postgres"], { postgres: { id: "fixture" } }),
    ).not.toThrow();
    expect(() => assertRequiredServices(["postgres"], {})).toThrow(
      "Generator requires unavailable services: postgres",
    );
  });
  test("unknown IDs cannot select a command", () => {
    for (const id of ["unregistered", "api-typecheck-projects"]) {
      expect(() => selectedGenerator(id)).toThrow(
        "Unknown regeneration generator",
      );
    }
  });
  for (const [id, definition] of Object.entries(PR_GENERATORS).flatMap(
    ([name, entry]) =>
      entry.verify === "outputs" ? [[name, entry] as const] : [],
  )) {
    test(`${id} admits exactly its registered output paths`, () => {
      // One concrete file per output, as the registry's own glob witness.
      const files = definition.outputs.map((output) =>
        output
          .replaceAll("**", "example/generated.ts")
          .replaceAll("*", "example"),
      );
      expect(() => assertOutputPaths(id, files)).not.toThrow();
      expect(() => assertOutputPaths(id, [...files, "README.md"])).toThrow(
        "Changes outside generator outputs: README.md",
      );
      const tree = fixture();
      try {
        for (const file of files) {
          tree.write(file);
        }
        expect(
          assertGeneratedTree({
            root: tree.root,
            generator: id,
            head: tree.head,
          }).toSorted(),
        ).toEqual(files.toSorted());
      } finally {
        tree.cleanup();
      }
    });
  }
  test.each(["tracked", "staged", "staged-and-restored", "untracked"])(
    "refuses an undeclared %s change",
    (kind) => {
      const tree = fixture();
      try {
        const file = kind === "untracked" ? "unexpected.txt" : "README.md";
        tree.write(file, "changed\n");
        if (kind === "staged" || kind === "staged-and-restored") {
          tree.git("add", file);
        }
        if (kind === "staged-and-restored") {
          tree.write(file, "fixture\n");
        }
        expect(() =>
          assertGeneratedTree({
            root: tree.root,
            generator: "query-plan-contracts",
            head: tree.head,
          }),
        ).toThrow(`Changes outside generator outputs: ${file}`);
      } finally {
        tree.cleanup();
      }
    },
  );
  test.each(["newline", "backslash"])(
    "refuses a written recording whose name holds a %s",
    (kind) => {
      const tree = fixture();
      const file = `${recordings}/deny${kind === "newline" ? "\n" : "\\"}x.gen.json`;
      try {
        tree.write(file);
        expect(() =>
          assertGeneratedTree({
            root: tree.root,
            generator: "chat-transcripts",
            head: tree.head,
          }),
        ).toThrow("Generated paths must be plain repository paths");
      } finally {
        tree.cleanup();
      }
    },
  );
  test.each([
    ["query-plan-contracts", "apps/api/src/tests/query-plans/contracts.json"],
  ])("%s may not delete a tracked output", (id, output) => {
    const tree = fixture();
    try {
      tree.write(output);
      tree.git("add", output);
      tree.git("commit", "--quiet", "-m", "fixture output");
      const head = tree.git("rev-parse", "HEAD");
      rmSync(path.join(tree.root, output));
      expect(() =>
        assertGeneratedTree({ root: tree.root, generator: id, head }),
      ).toThrow(`Generator may not delete its outputs: ${output}`);
    } finally {
      tree.cleanup();
    }
  });
  test("chat-transcripts may not delete a file that is not a recording", () => {
    const tree = fixture();
    try {
      rmSync(path.join(tree.root, "README.md"));
      expect(() =>
        assertGeneratedTree({
          root: tree.root,
          generator: "chat-transcripts",
          head: tree.head,
        }),
      ).toThrow("Changes outside generator outputs: README.md");
    } finally {
      tree.cleanup();
    }
  });
  test("only chat-transcripts opts in to deleting outputs", () => {
    expect(
      Object.entries(PR_GENERATORS)
        .filter(
          ([, definition]) =>
            definition.verify === "outputs" && definition.allowDeletions,
        )
        .map(([id]) => id),
    ).toEqual(["chat-transcripts"]);
  });
  test("chat-transcripts admits a deleted recording but not a dangling link in its place", () => {
    const tree = fixture();
    const output =
      "apps/web/src/components/chat/__fixtures__/recorded-conversations/retired.gen.json";
    try {
      tree.write(output);
      tree.git("add", output);
      tree.git("commit", "--quiet", "-m", "fixture recording");
      const head = tree.git("rev-parse", "HEAD");
      rmSync(path.join(tree.root, output));
      expect(
        assertGeneratedTree({
          root: tree.root,
          generator: "chat-transcripts",
          head,
        }),
      ).toEqual([output]);
      symlinkSync(
        path.join(tree.root, "missing.json"),
        path.join(tree.root, output),
      );
      expect(() =>
        assertGeneratedTree({
          root: tree.root,
          generator: "chat-transcripts",
          head,
        }),
      ).toThrow("Generated output must be a regular file");
    } finally {
      tree.cleanup();
    }
  });
  test("refuses a generated symlink and a generator-created commit", () => {
    const tree = fixture();
    const output = PR_GENERATORS["query-plan-contracts"].outputs[0];
    try {
      tree.write(output);
      rmSync(path.join(tree.root, output));
      symlinkSync(
        path.join(tree.root, "README.md"),
        path.join(tree.root, output),
      );
      expect(() =>
        assertGeneratedTree({
          root: tree.root,
          generator: "query-plan-contracts",
          head: tree.head,
        }),
      ).toThrow("Generated output must be a regular file");
      rmSync(path.join(tree.root, output));
      tree.write(output);
      tree.git("add", output);
      tree.git("commit", "--quiet", "-m", "fixture output");
      expect(() =>
        assertGeneratedTree({
          root: tree.root,
          generator: "query-plan-contracts",
          head: tree.head,
        }),
      ).toThrow("Generator moved the checked-out head");
    } finally {
      tree.cleanup();
    }
  });
});

describe("migration re-stamp check", () => {
  const oldName = "20260101000000_feature";
  const newName = "20260101020001_feature";
  const sql = (name: string) => `apps/api/drizzle/${name}/migration.sql`;
  const allowance = (name: string) =>
    `scripts/migration-lock-allowances/${name}.json`;
  const reference = "apps/api/src/db/online-migration-entries/feature.ts";
  const referenceText = (name: string) =>
    `export const entry = { introducedBy: "${name}", after: "${name}_backfill" };\n`;

  /** The base's newest migration, which a stale branch stamp predates. */
  const baseMigration = "20260101010000_main";
  const baseStamp = baseMigration.slice(0, 14);
  /**
   * A base holding one migration and a head adding another, with its lock
   * allowance and a reference.
   */
  const featureHead = (name = oldName) => {
    const tree = fixture();
    tree.write(sql(baseMigration), "select 0;\n");
    tree.git("add", ".");
    tree.git("commit", "--quiet", "-m", "main");
    const base = tree.git("rev-parse", "HEAD");
    tree.write(sql(name), "select 1;\n");
    tree.write(allowance(name), '{"add-column":"reviewed"}\n');
    tree.write(reference, referenceText(name));
    tree.git("add", ".");
    tree.git("commit", "--quiet", "-m", "feature");
    return { ...tree, base, head: tree.git("rev-parse", "HEAD") };
  };
  const move = (root: string, from: string, to: string) => {
    mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
    renameSync(path.join(root, from), path.join(root, to));
  };
  /** What the re-stamp writes: the moves and the rewritten reference. */
  const restamp = (root: string, stampTo = newName, from = oldName) => {
    move(root, `apps/api/drizzle/${from}`, `apps/api/drizzle/${stampTo}`);
    move(root, allowance(from), allowance(stampTo));
    writeFileSync(
      path.join(root, reference),
      referenceText(stampTo).replace(
        `${stampTo}_backfill`,
        () => `${from}_backfill`,
      ),
    );
  };
  const check = (tree: ReturnType<typeof featureHead>) =>
    assertGeneratedTree({
      root: tree.root,
      generator: "migration-restamp",
      head: tree.head,
      base: tree.base,
    });

  test("admits the moves and name rewrites of a re-stamp", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      expect(check(tree).toSorted()).toEqual(
        [
          allowance(newName),
          allowance(oldName),
          reference,
          sql(newName),
          sql(oldName),
        ].toSorted(),
      );
    } finally {
      tree.cleanup();
    }
  });

  test("admits an unchanged head", () => {
    const tree = featureHead();
    try {
      expect(check(tree)).toEqual([]);
    } finally {
      tree.cleanup();
    }
  });

  test("admits a move onto the name another migration is leaving", () => {
    const tree = featureHead();
    const second = "20260101020001_feature";
    try {
      tree.write(sql(second), "select 2;\n");
      tree.git("add", ".");
      tree.git("commit", "--quiet", "-m", "second");
      const head = tree.git("rev-parse", "HEAD");
      move(tree.root, sql(second), sql("20260101020002_feature"));
      move(
        tree.root,
        `apps/api/drizzle/${oldName}`,
        `apps/api/drizzle/${second}`,
      );
      move(tree.root, allowance(oldName), allowance(second));
      writeFileSync(
        path.join(tree.root, reference),
        referenceText(second).replace(
          `${second}_backfill`,
          () => `${oldName}_backfill`,
        ),
      );
      expect(() => check({ ...tree, head })).not.toThrow();
    } finally {
      tree.cleanup();
    }
  });

  test("refuses an edit beside a rewritten reference", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      writeFileSync(
        path.join(tree.root, reference),
        `${referenceText(newName)}export const extra = 1;\n`,
      );
      expect(() => check(tree)).toThrow(
        `Changes beyond a migration re-stamp: ${reference}`,
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a file the re-stamp does not move", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      tree.write("apps/api/src/extra.ts", "export {};\n");
      expect(() => check(tree)).toThrow(
        "Changes beyond a migration re-stamp: apps/api/src/extra.ts",
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a deletion that is not a move", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      rmSync(path.join(tree.root, "README.md"));
      expect(() => check(tree)).toThrow(
        "Changes beyond a migration re-stamp: README.md",
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a move that changes the SQL", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      writeFileSync(path.join(tree.root, sql(newName)), "select 2;\n");
      expect(() => check(tree)).toThrow(
        `Re-stamp must keep ${oldName}'s name, order and SQL`,
      );
    } finally {
      tree.cleanup();
    }
  });

  // A far-future stamp is pulled back toward the clock.
  test("admits a move to an earlier stamp that still follows the base", () => {
    const farFuture = "20991231000000_feature";
    const tree = featureHead(farFuture);
    try {
      restamp(tree.root, newName, farFuture);
      expect(() => check(tree)).not.toThrow();
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a stamp that does not follow the base's newest", () => {
    for (const stampTo of ["20260101005000_feature", `${baseStamp}_feature`]) {
      const tree = featureHead();
      try {
        restamp(tree.root, stampTo);
        expect(() => check(tree)).toThrow(
          `stamp it after the base's newest migration (${baseStamp})`,
        );
      } finally {
        tree.cleanup();
      }
    }
  });

  test("refuses moving a migration the base already has", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      move(
        tree.root,
        `apps/api/drizzle/${baseMigration}`,
        "apps/api/drizzle/20260101030000_main",
      );
      expect(() => check(tree)).toThrow(
        "Re-stamp did not move each added migration to one new name",
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a re-stamp that reorders the branch's migrations", () => {
    const tree = featureHead();
    const later = "20260101000500_later";
    try {
      tree.write(sql(later), "select 2;\n");
      tree.git("add", ".");
      tree.git("commit", "--quiet", "-m", "later");
      const head = tree.git("rev-parse", "HEAD");
      restamp(tree.root, "20260101020002_feature");
      move(
        tree.root,
        `apps/api/drizzle/${later}`,
        "apps/api/drizzle/20260101020001_later",
      );
      expect(() => check({ ...tree, head })).toThrow(
        `Re-stamp must keep ${oldName}'s name, order and SQL`,
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a re-stamp that leaves a named file behind", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      move(tree.root, allowance(newName), allowance(oldName));
      expect(() => check(tree)).toThrow(
        `Re-stamp left a moved migration's name behind: ${allowance(oldName)}`,
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a re-stamp that leaves a reference behind", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      writeFileSync(path.join(tree.root, reference), referenceText(oldName));
      expect(() => check(tree)).toThrow(
        `Re-stamp left a moved migration's name behind: ${reference}`,
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a move outside the re-stamp's naming rule", () => {
    const tree = featureHead();
    const nested = `apps/api/${oldName}/notes.md`;
    try {
      tree.write(nested, "notes\n");
      tree.git("add", ".");
      tree.git("commit", "--quiet", "-m", "nested");
      const head = tree.git("rev-parse", "HEAD");
      restamp(tree.root);
      move(tree.root, nested, `apps/api/${newName}/notes.md`);
      expect(() => check({ ...tree, head })).toThrow(
        "Changes beyond a migration re-stamp",
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a staged change, since the push carries the disk", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      tree.git("add", reference);
      expect(() => check(tree)).toThrow(
        `A re-stamp stages nothing: ${reference}`,
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a mode change on a rewritten or moved file", () => {
    for (const file of [reference, allowance(newName)]) {
      const tree = featureHead();
      try {
        restamp(tree.root);
        chmodSync(path.join(tree.root, file), 0o755);
        expect(() => check(tree)).toThrow(
          `Changes beyond a migration re-stamp: ${file}`,
        );
      } finally {
        tree.cleanup();
      }
    }
  });

  test("keeps a byte order mark in a rewritten reference", () => {
    const tree = featureHead();
    try {
      writeFileSync(
        path.join(tree.root, reference),
        `\uFEFF${referenceText(oldName)}`,
      );
      tree.git("add", ".");
      tree.git("commit", "--quiet", "-m", "byte order mark");
      const head = tree.git("rev-parse", "HEAD");
      restamp(tree.root);
      writeFileSync(
        path.join(tree.root, reference),
        `\uFEFF${referenceText(newName).replace(`${newName}_backfill`, () => `${oldName}_backfill`)}`,
      );
      expect(() => check({ ...tree, head })).not.toThrow();
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a removed migration without a moved copy", () => {
    const tree = featureHead();
    try {
      rmSync(path.join(tree.root, sql(oldName)));
      expect(() => check(tree)).toThrow(
        "Re-stamp did not move each added migration to one new name",
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a rewrite without any move", () => {
    const tree = featureHead(newName);
    try {
      writeFileSync(
        path.join(tree.root, reference),
        referenceText("20260101030000_feature"),
      );
      expect(() => check(tree)).toThrow(
        "A re-stamp changes files only by moving a migration",
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses an irregular path before reading it", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      tree.write("apps/api/drizzle/.hidden", "x\n");
      expect(() => check(tree)).toThrow(
        'Generated paths must be plain repository paths: "apps/api/drizzle/.hidden"',
      );
    } finally {
      tree.cleanup();
    }
  });

  test("refuses a moved file replaced by a link", () => {
    const tree = featureHead();
    try {
      restamp(tree.root);
      rmSync(path.join(tree.root, allowance(newName)));
      symlinkSync(
        path.join(tree.root, "README.md"),
        path.join(tree.root, allowance(newName)),
      );
      expect(() => check(tree)).toThrow(
        "Generated output must be a regular file",
      );
    } finally {
      tree.cleanup();
    }
  });
});

test("manual regeneration uses the existing App only after target and output checks", () => {
  const source = readFileSync(
    new URL("../.github/workflows/autofix.yml", import.meta.url),
    "utf-8",
  );
  const workflow: unknown = Bun.YAML.parse(source);
  const steps = workflowJobSteps(workflow, "regenerate-requested-files");
  const controls = workflowStepByName(steps, "Checkout regeneration controls");
  const preserve = workflowStepByName(steps, "Preserve regeneration controls");
  expect(controls).toHaveProperty(
    "with.sparse-checkout",
    expect.stringContaining("packages/scripts/src/git-tracked-paths.ts"),
  );
  expect(preserve).toHaveProperty(
    "run",
    expect.stringMatching(
      /bun build .+pr-regeneration\.ts .+--outfile "\$RUNNER_TEMP\/pr-regeneration\.ts".+sha256sum "\$RUNNER_TEMP\/pr-regeneration\.ts"/su,
    ),
  );
  const request = workflowStepByName(steps, "Verify regeneration request");
  const checkout = workflowStepByName(steps, "Checkout regeneration head");
  const outputs = workflowStepByName(steps, "Verify generated outputs");
  const current = workflowStepByName(steps, "Verify current regeneration head");
  const push = workflowStepByName(steps, "Push regenerated files");
  expect(steps.indexOf(preserve)).toBeLessThan(steps.indexOf(request));
  expect(steps.indexOf(request)).toBeLessThan(steps.indexOf(checkout));
  expect(steps.indexOf(outputs)).toBeLessThan(steps.indexOf(current));
  expect(steps.indexOf(current)).toBeLessThan(steps.indexOf(push));
  const submission = workflowStepByName(
    steps,
    "Verify regeneration submission",
  );
  expect(steps.indexOf(push)).toBeLessThan(steps.indexOf(submission));
  expect(push).toHaveProperty("id", "regeneration-push");
  expect(push).toHaveProperty("continue-on-error", true);
  expect(submission).toHaveProperty(
    "if",
    `\${{ !cancelled() && steps.regeneration-push.outcome != 'skipped' }}`,
  );
  expect(submission).toHaveProperty("env", {
    SUBMISSION_OUTCOME: `\${{ steps.regeneration-push.outcome }}`,
    AUTOFIX_STARTED: `\${{ steps.regeneration-push.outputs.autofix_started }}`,
  });
  expect(current).toHaveProperty(
    "run",
    expect.stringContaining('check "$GENERATOR_ID" "$HEAD_SHA"'),
  );
  expect(
    steps.filter(
      (step) =>
        typeof step["uses"] === "string" &&
        step["uses"].startsWith("autofix-ci/action@"),
    ),
  ).toEqual([push]);
  expect(checkout).toHaveProperty(
    "with.ref",
    `\${{ steps.target.outputs.head }}`,
  );
  expect(checkout).toHaveProperty("with.persist-credentials", false);
  const tooling = workflowStepByName(steps, "Setup regeneration tooling");
  expect(tooling).toHaveProperty(
    "with.save",
    `\${{ github.ref == 'refs/heads/main' }}`,
  );
  const run = workflowStepByName(steps, "Run owning generator");
  expect(run).toHaveProperty(
    "env.JOB_SERVICES",
    `\${{ toJSON(job.services) }}`,
  );
  expect(run).not.toHaveProperty("env.STELLA_LOCAL_AUTOFIX");
  expect(push).toHaveProperty(
    "uses",
    "autofix-ci/action@c5b2d67aa2274e7b5a18224e8171550871fc7e4a",
  );
  expect(source).toContain(
    "format('dispatch-pr-{0}-run-{1}', inputs.pr, github.run_id)",
  );
  expect(source).toContain(
    `cancel-in-progress: \${{ github.event_name == 'pull_request' }}`,
  );
  expect(source).not.toContain("contents: write");
  expect(source).not.toContain("secrets.");
  const raw = workflow;
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("jobs" in raw) ||
    typeof raw.jobs !== "object" ||
    raw.jobs === null ||
    !("regenerate-requested-files" in raw.jobs)
  ) {
    throw new TypeError("Missing regeneration job");
  }
  const job = raw.jobs["regenerate-requested-files"];
  expect(job).toHaveProperty("if", "github.event_name == 'workflow_dispatch'");
  expect(job).toHaveProperty("permissions", {
    contents: "read",
    "pull-requests": "read",
  });
  if (typeof job !== "object" || job === null) {
    throw new TypeError("Expected regeneration job");
  }
  const services =
    "services" in job &&
    typeof job["services"] === "object" &&
    job["services"] !== null
      ? Object.keys(job["services"])
      : [];
  for (const generator of Object.values(PR_GENERATORS)) {
    expect(services).toEqual([...generator.services]);
  }
});

test("regeneration submission accepts started tasks and rejects unconfirmed failures", () => {
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/autofix.yml", import.meta.url),
      "utf-8",
    ),
  );
  const submission = workflowStepByName(
    workflowJobSteps(workflow, "regenerate-requested-files"),
    "Verify regeneration submission",
  );
  const script = submission["run"];
  if (typeof script !== "string") {
    throw new TypeError("Missing regeneration submission script");
  }
  for (const [outcome, started, expected] of [
    ["success", "false", 0],
    ["success", "true", 0],
    ["failure", "true", 0],
    ["failure", "false", 1],
    ["failure", "", 1],
    ["cancelled", "true", 1],
    ["unknown", "true", 1],
  ] as const) {
    const result = Bun.spawnSync(["bash", "-c", script], {
      env: {
        ...process.env,
        SUBMISSION_OUTCOME: outcome,
        AUTOFIX_STARTED: started,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(expected);
  }
});
