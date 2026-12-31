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

import { DEPLOY_ENV_CONTRACT } from "../apps/api/src/deploy-env-contract";
import {
  choosePreview,
  deliveredSha,
  deliveriesUnderway,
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

test("a preview being delivered is not planned again, unless the server moved past it", () =>
  repo((base) => {
    const ready = commit({ "apps/mobile/index.ts": "ready" });
    const live = { tag: "v1.0.0", commit: base };
    const plan = { main: ready, live, delivered: [base] };
    expect(choosePreview({ ...plan, underway: [ready] })).toEqual({
      status: "settled",
      reason: "This preview is already being delivered.",
    });
    expect(choosePreview({ ...plan, underway: [base] }).candidate).toBe(ready);

    const main = commit({
      [cli]: 'export const CLI_VERSION = "1.0.1";\nexport const mode = true;',
    });
    const promoted = { tag: "v1.0.1", commit: main };
    expect(
      choosePreview({ ...plan, main, live: promoted, underway: [ready] })
        .candidate,
    ).toBe(main);
  }));

test("only a run that has not ended is underway, for its own platform", () => {
  const head = "a".repeat(40);
  const chosen = "b".repeat(40);
  const rows = [
    `3\t1\tactive\t${head}\tRelease Mobile iOS ${chosen} preview`,
    `2\t1\tactive\t${head}\tRelease Mobile iOS production`,
    `1\t1\tfailure\t${head}\tRelease Mobile iOS ${head} preview`,
  ].join("\n");
  expect(deliveriesUnderway(rows, "ios")).toEqual([chosen]);
  expect(deliveriesUnderway(rows, "android")).toEqual([]);
  expect(deliveriesUnderway("", "ios")).toEqual([]);
});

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

test("a dispatch without a candidate ends cleanly only when no preview is left to send", () =>
  repo((base) => {
    const ready = commit({ "apps/mobile/index.ts": "ready" });
    const main = commit({
      [floor]: '{"minimumVersion":"1.0.1","supportDays":60}',
      "apps/mobile/index.ts": "requires server",
    });
    const live = { tag: "v1.0.0", commit: base };
    const promoted = { tag: "v1.0.1", commit: main };
    git("checkout", "-qb", "beside", base);
    const beside = {
      tag: "v1.0.2",
      commit: commit({ [cli]: "export const mode = true;" }),
    };
    git("checkout", "-q", "main");
    const outcomes = {
      outstanding: choosePreview({ main, live, delivered: [base] }),
      "waits for server changes": choosePreview({
        main,
        live,
        requested: ready,
        delivered: [ready],
      }),
      "replaced by a newer phone": choosePreview({
        main,
        live,
        requested: base,
        delivered: [],
      }),
      delivered: choosePreview({ main, live: promoted, delivered: [main] }),
      "no live server": choosePreview({
        main,
        live: undefined,
        requested: ready,
        delivered: [],
      }),
      "no stable release": choosePreview({
        main,
        live: { ...live, tag: "v1.0.0-rc.1" },
        requested: ready,
        delivered: [],
      }),
      "server went back a version": choosePreview({
        main,
        live,
        requested: main,
        delivered: [base],
      }),
      "no commit fits the server": choosePreview({
        main,
        live: beside,
        requested: ready,
        delivered: [base],
      }),
      "newer delivery": choosePreview({ main, live, delivered: [main] }),
    };
    const green = (stage: string) =>
      Object.entries(outcomes)
        .filter(([, choice]) => stageSucceeds(stage, choice))
        .map(([name]) => name);
    expect(green("dispatch")).toEqual([
      "outstanding",
      "waits for server changes",
      "replaced by a newer phone",
      "delivered",
    ]);
    expect(green("checkout")).toEqual(["outstanding"]);
    expect(green("upload")).toEqual(["outstanding"]);
    expect(green("plan")).toEqual(Object.keys(outcomes));
    expect(choosePreview({ main, live: beside, delivered: [base] })).toEqual({
      status: "settled",
      reason: "Preview waits for server changes after v1.0.2.",
    });
  }));

test("a dispatch fails while the live server answers but is not ready", () =>
  repo((base) => {
    git("update-ref", "refs/remotes/origin/main", base);
    git("tag", "--no-sign", "v1.0.0");
    const readiness = {
      status: "starting",
      commit: base,
      ...Object.fromEntries(
        DEPLOY_ENV_CONTRACT.flatMap(({ readinessField }) =>
          readinessField === undefined ? [] : [[readinessField, "production"]],
        ),
      ),
    };
    writeFileSync("output", "");
    writeFileSync(
      "preload.ts",
      `globalThis.fetch = async () => Response.json(${JSON.stringify(readiness)});\n`,
    );
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        "./preload.ts",
        path.join(import.meta.dir, "mobile-preview.ts"),
        "dispatch",
        base,
      ],
      {
        env: {
          ...process.env,
          GITHUB_OUTPUT: "output",
          GITHUB_STEP_SUMMARY: "summary",
        },
      },
    );
    expect(readFileSync("summary", "utf-8")).toBe(
      "Preview waits for a published production server.\n",
    );
    expect(readFileSync("output", "utf-8")).toBe("");
    expect(run.exitCode).toBe(1);
  }));
