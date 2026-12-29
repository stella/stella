import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  choosePreview,
  deliveredSha,
  lastDelivery,
  stageSucceeds,
  staysReady,
} from "./mobile-preview";
import { git, serverMatches } from "./mobile-preview-scope";

const cli = "packages/cli/src/generated/cli-version.ts";
const floor = "apps/api/src/lib/mcp-connectors/desktop-support-floor.json";
const lock = (version: string, integrity = "sha512-a") =>
  JSON.stringify({
    workspaces: {
      "apps/mobile": {
        name: "@stll/mobile",
        dependencies: { "@stll/cli": "workspace:*" },
      },
      "apps/api": {
        name: "@stll/api",
        version,
        dependencies: { "@stll/cli": "workspace:*", external: "^1" },
      },
      "packages/cli": { name: "@stll/cli", version },
    },
    packages: {
      "@stll/cli": ["@stll/cli@workspace:packages/cli"],
      external: ["external@1.0.0", "", {}, integrity],
    },
  });
const stamps = (version: string) => ({
  "bun.lock": lock(version),
  "apps/api/package.json": JSON.stringify({ name: "@stll/api", version }),
  "packages/cli/package.json": JSON.stringify({ name: "@stll/cli", version }),
  [floor]: JSON.stringify({ minimumVersion: version, supportDays: 30 }),
  [cli]: `export const CLI_VERSION = "${version}";`,
});
const commit = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  git("add", "--", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "fixture",
  );
  return git("rev-parse", "HEAD");
};
const repo = (run: (base: string) => void) => {
  const dir = mkdtempSync(path.join(tmpdir(), "preview-"));
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    git("init", "-q", "-b", "main");
    run(
      commit({
        ...stamps("1.0.0"),
        "package.json": "{}",
        "apps/mobile/index.ts": "first",
      }),
    );
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
};

test("a sibling release matches across workspace, lock, CLI and desktop version stamps, tests and docs", () =>
  repo((base) => {
    git("checkout", "-qb", "release");
    const release = commit(stamps("1.0.1"));
    git("checkout", "-q", "main");
    const main = commit({
      "apps/mobile/index.ts": "second",
      "apps/api/test.test.ts": "test",
      "packages/cli/README.md": "docs",
    });
    expect(serverMatches(release, main)).toBe(true);
    const live = { tag: "v1.0.1", commit: release };
    expect(choosePreview({ main, live, delivered: [base] }).candidate).toBe(
      main,
    );
    expect(
      choosePreview({ main, live, delivered: [base, main], requested: main })
        .candidate,
    ).toBeUndefined();
    expect(
      choosePreview({ main, live: undefined, delivered: [] }).candidate,
    ).toBeUndefined();
    expect(
      choosePreview({
        main,
        live: { ...live, tag: "v1.0.1-rc.1" },
        delivered: [],
      }).candidate,
    ).toBeUndefined();
  }));

for (const [file, change] of Object.entries({
  [floor]: '{"minimumVersion":"1.0.1","supportDays":60}',
  [cli]: 'export const CLI_VERSION = "1.0.1";\nexport const mode = true;',
  "packages/cli/package.json":
    '{"name":"@stll/cli","version":"1.0.1","main":"other.ts"}',
  "bun.lock": lock("1.0.1", "sha512-b"),
  "apps/api/src/lib/auth/api-access-token.ts": "taskGrant",
  "packages/cli/src/prompt.md": "runtime",
  "packages/cli/src/contract.ts": "expectedThread",
})) {
  test(`server input ${file} waits until promotion and an older server cannot roll a phone back`, () =>
    repo((base) => {
      const ready = commit({ "apps/mobile/index.ts": "ready" });
      const main = commit({
        [file]: change,
        "apps/mobile/index.ts": "requires server",
      });
      const live = { tag: "v1.0.0", commit: base };
      expect(serverMatches(base, main)).toBe(false);
      expect(choosePreview({ main, live, delivered: [base] }).candidate).toBe(
        ready,
      );
      expect(
        choosePreview({ main, live, requested: main, delivered: [base] })
          .candidate,
      ).toBeUndefined();
      expect(choosePreview({ main, live, delivered: [main] }).reason).toContain(
        "newer preview",
      );
      const promoted = { tag: "v1.0.1", commit: main };
      expect(
        choosePreview({ main, live: promoted, delivered: [ready] }).candidate,
      ).toBe(main);
      expect(
        choosePreview({ main, live: promoted, requested: ready, delivered: [] })
          .candidate,
      ).toBeUndefined();
    }));
}

test("receipts use the actual checkout and separate variants and platforms", () => {
  const head = "a".repeat(40);
  const actual = "b".repeat(40);
  expect(deliveredSha(`${head}\tRelease Mobile iOS preview`)).toBe(head);
  expect(deliveredSha(`${head}\tRelease Mobile iOS ${actual} preview`)).toBe(
    actual,
  );
  expect(
    deliveredSha(`${head}\tPublish Mobile Update ${actual} preview ios`),
  ).toBe(actual);
  expect(deliveredSha(`${head}\tPublish Mobile Update preview both`)).toBe(
    head,
  );
  expect(
    deliveredSha(`${head}\tPublish Mobile Update preview android`),
  ).toBeUndefined();
  expect(
    deliveredSha(`${head}\tRelease Mobile iOS production`),
  ).toBeUndefined();
});

const workflow = (name: string) =>
  readFileSync(
    path.join(import.meta.dir, "../.github/workflows", `${name}.yml`),
    "utf-8",
  );
test("promotion only requests a plan on main and both preview paths recheck before upload", () => {
  const promotion = workflow("mobile-preview-promotion");
  expect(promotion).toContain('workflow_id: "mobile-release-plan.yml"');
  expect(promotion).toContain('ref: "main"');
  const plan = workflow("mobile-release-plan");
  expect(plan).toContain("preview_sha:");
  expect(plan).toContain("cancel-in-progress: false");
  expect(plan).toMatch(/ref: main[\s\S]+mobile-preview\.ts plan/u);
  expect(promotion).toContain("workflow_run.conclusion == 'success'");
  expect(promotion).toContain("workflow_run.head_branch == 'main'");
  expect(promotion).not.toContain("actions/checkout");
  expect(plan).toMatch(
    /id: confirm\n[\s\S]+mobile-preview\.ts dispatch[\s\S]+if: steps\.confirm\.outputs\.candidate != ''\n/u,
  );
  for (const name of ["release-mobile-ios", "publish-mobile-update"]) {
    const source = workflow(name);
    expect(source).toContain("inputs.variant == 'preview' && 'mobile-preview'");
    expect(source).toMatch(
      /mobile-preview\.ts checkout[\s\S]+mobile-preview\.ts" upload "[^\n]+\s+- name: Upload/u,
    );
  }
});

test("an upload survives a later job failure and an unreadable receipt stops planning", () => {
  const head = "a".repeat(40);
  const attempted = "b".repeat(40);
  const rows = [
    `2\t1\tfailure\t${head}\tRelease Mobile iOS ${attempted} preview`,
    `1\t1\tsuccess\t${head}\tRelease Mobile iOS preview`,
  ].join("\n");
  expect(lastDelivery(rows, "ios", () => true)).toBe(attempted);
  expect(lastDelivery(rows, "ios", () => false)).toBe(head);
  expect(() =>
    lastDelivery(rows.replace(attempted, "bad"), "ios", () => false),
  ).toThrow("Unknown mobile release title");
});
test("shared mobile changes qualify for delivery when the server matches", () =>
  repo((base) => {
    const main = commit({ "packages/cli/index.ts": "new" });
    expect(
      choosePreview({
        main,
        live: { tag: "v1.0.2", commit: main },
        delivered: [base],
      }).candidate,
    ).toBe(main);
  }));

test("an active rerun includes the preceding upload attempt", () => {
  const head = "a".repeat(40);
  const row = `2\t2\tactive\t${head}\tPublish Mobile Update preview both`;
  expect(
    lastDelivery(row, "ios", (id, attempt) => id === "2" && attempt === "1"),
  ).toBe(head);
  expect(
    lastDelivery(row.replace("2\t2", "2\t1"), "ios", () => true),
  ).toBeUndefined();
});
test("upload waits if a subsequent readiness probe sees a different server", async () => {
  const wait = async () => {};
  const answers = ["first", "second"];
  expect(await staysReady("first", async () => answers.shift(), wait)).toBe(
    false,
  );
  let reads = 1;
  expect(
    await staysReady(
      "first",
      async () => {
        reads++;
        return "first";
      },
      wait,
    ),
  ).toBe(true);
  expect(reads).toBe(5);
});

test("a dispatch without a candidate ends cleanly only when its inputs were readable", () => {
  const candidate = "a".repeat(40);
  expect(stageSucceeds("dispatch", { readable: true })).toBe(true);
  expect(stageSucceeds("dispatch", { readable: false })).toBe(false);
  expect(stageSucceeds("plan", { readable: false })).toBe(true);
  for (const stage of ["checkout", "upload"]) {
    expect(stageSucceeds(stage, { readable: true })).toBe(false);
    expect(stageSucceeds(stage, { candidate, readable: true })).toBe(true);
  }
});
