import { afterEach, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const mac = "Stella-macos-universal.app.tar.gz";
const windows = "Stella-windows-x64-setup.exe";
const arm = "Stella-windows-arm64-setup.exe";
const files = [
  mac,
  windows,
  arm,
  "Stella-macos-universal.dmg",
  ...[mac, windows, arm].map((name) => `${name}.sig`),
];
const repository = "example/sample";

const fixture = () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "desktop-starts-"));
  directories.push(cwd);
  mkdirSync(path.join(cwd, "desktop-starts"));
  for (const name of ["assets.py", "recover.sh"]) {
    copyFileSync(
      path.join(import.meta.dir, "desktop-starts", name),
      path.join(cwd, "desktop-starts", name),
    );
  }
  const output = path.join(cwd, "output");
  const save = (file: string, data: unknown) =>
    writeFileSync(path.join(cwd, file), JSON.stringify(data));
  const read = (file: string) => readFileSync(path.join(cwd, file), "utf-8");
  const release = (version: string, items = files) =>
    save(version, {
      tag_name: `v${version}`,
      draft: false,
      prerelease: false,
      assets: items.map((name, id) => ({
        name,
        id: id + 1,
        digest: `sha256:${"a".repeat(64)}`,
        state: "uploaded",
        size: 5,
      })),
    });
  const feed = (version: string) => {
    const url = (name: string) =>
      `https://github.com/${repository}/releases/download/v${version}/${name}`;
    save("feed", {
      version,
      platforms: {
        "darwin-aarch64": { url: url(mac) },
        "windows-x86_64": { url: url(windows) },
      },
    });
  };
  feed("1.2.3");
  release("1.2.3");
  release("1.2.4");
  save("receipt", {
    name: "desktop-starts-42",
    workflow_run: { id: 42 },
    expired: false,
  });
  save("status", 200);
  writeFileSync(
    path.join(cwd, "retry.sh"),
    'set -eu\necho "$@" > request\ncat feed\nprintf " "\ncat status\n',
  );
  writeFileSync(
    path.join(cwd, "gh-retry.sh"),
    `set -eu
case "$*" in
  "api repos/example/sample/releases/tags/v1.2.3") cat 1.2.3 ;;
  "api repos/example/sample/releases/tags/v1.2.4") cat 1.2.4 ;;
  "api repos/example/sample/actions/artifacts/3") cat receipt ;;
  "api repos/stella/stella/actions/runs/42") cat run ;;
  "api repos/stella/stella/actions/runs/42/jobs?per_page=100") cat jobs ;;
  "api repos/stella/stella/actions/runs/42/artifacts?per_page=100") cat artifacts ;;
  "api --method "*) echo "$*" ;;
  *) exit 1 ;;
esac
`,
  );
  const run = (cmd: string[], env: Record<string, string> = {}) =>
    Bun.spawnSync(cmd, {
      cwd,
      env: {
        PATH: process.env["PATH"],
        GITHUB_REPOSITORY: repository,
        GITHUB_RUN_ID: "42",
        GITHUB_OUTPUT: output,
        CHANNEL: "prod",
        APP_VERSION: "1.2.4",
        RECEIPT_ID: "3",
        ...env,
      },
    });
  const assets = (mode: string, pair = "") =>
    run(["python3", "desktop-starts/assets.py", mode], { DESKTOP_PAIR: pair });
  return { assets, feed, read, release, run, save, output, cwd };
};

const desktopWorkflow = (): unknown =>
  Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/release-desktop.yml", import.meta.url),
      "utf-8",
    ),
  );

test("a failed platform can finish a partial upload until the feed serves that version", () => {
  const { assets, feed, release, save } = fixture();
  const workflow = desktopWorkflow();
  const steps = workflowJobSteps(workflow, "build");
  const guard = workflowStepByName(steps, "Check the served desktop version");
  const upload = workflowStepByName(
    steps,
    "Upload installers to GitHub Release",
  );
  expect(guard["if"]).toBeUndefined();
  expect(guard["env"]).toMatchObject({
    CHANNEL: `\${{ needs.resolve.outputs.channel }}`,
    APP_VERSION: `\${{ needs.resolve.outputs.app_version }}`,
  });
  expect(guard["run"]).toContain('assets.py" before-upload');
  expect(steps.indexOf(guard)).toBe(steps.indexOf(upload) - 1);

  release("1.2.4", [mac, `${mac}.sig`]);
  expect(assets("pin").exitCode).not.toBe(0);
  expect(assets("before-upload").exitCode).toBe(0);
  release("1.2.4");
  expect(assets("pin").exitCode).toBe(0);
  // A failed job may rerun after upload, before the manifest is served.
  expect(assets("before-upload").exitCode).toBe(0);
  feed("1.2.4");
  expect(assets("before-upload").exitCode).not.toBe(0);
  save("feed", {});
  expect(assets("before-upload").exitCode).not.toBe(0);
});

test("carrying the served desktop forward does not run the build upload guard", () => {
  const steps = workflowJobSteps(desktopWorkflow(), "carry-forward");
  expect(
    workflowStepByName(steps, "Copy previous stable desktop assets forward"),
  ).toBeDefined();
  expect(JSON.stringify(steps)).not.toContain("before-upload");
});

test("after a feed write a failed manifest job resumes invalidation only", () => {
  const { assets, cwd, feed, read, run, save } = fixture();
  expect(assets("pin").exitCode).toBe(0);
  const pair = read("desktop-starts.json");
  feed("1.2.4");
  writeFileSync(path.join(cwd, "latest.json"), read("feed"));
  const step = workflowStepByName(
    workflowJobSteps(desktopWorkflow(), "manifest"),
    "Mirror latest.json to downloads CDN",
  );
  const mirror = () =>
    run(
      [
        "bash",
        "-ec",
        `aws() { echo "$*" >> calls; }
${String(step["run"])}`,
      ],
      {
        RUNNER_TEMP: cwd,
        BUCKET: "example",
        DIST_ID: "test",
        DESKTOP_PAIR: pair,
      },
    );
  feed("1.2.3");
  expect(assets("before-manifest", pair).stdout.toString().trim()).toBe(
    "publish",
  );
  feed("1.2.2");
  expect(mirror().exitCode).not.toBe(0);
  feed("1.2.4");
  mkdirSync(path.join(cwd, "scripts"));
  writeFileSync(
    path.join(cwd, "scripts/build-updater-manifest.sh"),
    "cat feed\n",
  );
  const upload = workflowStepByName(
    workflowJobSteps(desktopWorkflow(), "manifest"),
    "Build and upload latest.json",
  );
  const result = run(["bash", "-ec", String(upload["run"])], {
    RUNNER_TEMP: cwd,
    DESKTOP_PAIR: pair,
    GH_RETRY_SCRIPT: path.join(cwd, "gh-retry.sh"),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const resumed = mirror();
  expect(resumed.exitCode, resumed.stderr.toString()).toBe(0);
  expect(read("calls").trim().split("\n")).toEqual([
    expect.stringContaining("cloudfront create-invalidation"),
  ]);
  save("feed", {
    ...JSON.parse(read("feed")),
    platforms: { ...JSON.parse(read("feed")).platforms, extra: {} },
  });
  expect(mirror().exitCode).not.toBe(0);
});

test("only an explicit missing channel or an older desktop version allows upload", () => {
  const { assets, feed, read, run, save } = fixture();
  const rc = () =>
    run(["python3", "desktop-starts/assets.py", "before-upload"], {
      CHANNEL: "rc",
      APP_VERSION: "1.2.4-rc.10",
    });
  const manifest = () =>
    run(["python3", "desktop-starts/assets.py", "before-manifest"], {
      CHANNEL: "rc",
    });
  feed("1.2.4-rc.10");
  save("latest.json", JSON.parse(read("feed")));
  expect(manifest().stdout.toString().trim()).toBe("resume");
  feed("1.2.4-rc.11");
  expect(manifest().exitCode).not.toBe(0);
  feed("1.2.4-rc.9");
  expect(manifest().stdout.toString().trim()).toBe("publish");
  expect(rc().exitCode).toBe(0);
  expect(read("request").trim()).toEndWith("/desktop/rc/latest.json");
  for (const version of ["1.2.4-rc.10", "1.2.4-rc.11", "1.2.3"]) {
    feed(version);
    expect(rc().exitCode).not.toBe(0);
  }
  feed("1.2.10");
  expect(assets("before-upload").exitCode).not.toBe(0);
  save("feed", null);
  expect(rc().exitCode).not.toBe(0);
  save("status", 500);
  expect(rc().exitCode).not.toBe(0);
  save("status", 404);
  expect(rc().exitCode).toBe(0);
});

test("a stable desktop upgrade keeps the exact files and run receipt", () => {
  const { assets, read, release, save, feed, cwd } = fixture();
  const pin = assets("pin");
  expect(pin.exitCode, pin.stderr.toString()).toBe(0);
  const pair = read("desktop-starts.json");
  expect(read("output")).toBe(`pair=${pair}\n`);
  expect(assets("verify", pair).exitCode).toBe(0);
  release("1.2.3", files.toReversed());
  expect(assets("verify", pair).exitCode).not.toBe(0);
  release("1.2.3");
  release("1.2.4", files.toReversed());
  expect(assets("verify", pair).exitCode).not.toBe(0);
  release("1.2.4");
  const changed = read("1.2.4").replace("sha256:a", "sha256:b");
  writeFileSync(path.join(cwd, "1.2.4"), changed);
  expect(assets("verify", pair).exitCode).not.toBe(0);
  release("1.2.4");
  save("receipt", {
    name: "desktop-starts-42",
    workflow_run: { id: 43 },
    expired: false,
  });
  expect(assets("verify", pair).exitCode).not.toBe(0);
  save("receipt", {
    name: "desktop-starts-42",
    workflow_run: { id: 42 },
    expired: true,
  });
  expect(assets("verify", pair).exitCode).not.toBe(0);
  release("1.2.4", files.slice(1));
  expect(assets("pin").exitCode).not.toBe(0);
  release("1.2.4");
  feed("1.2.4");
  expect(assets("pin").exitCode).not.toBe(0);
});

test("recovery restarts checks or discards the receipt only before publication", () => {
  const { save, run } = fixture();
  save("run", {
    path: ".github/workflows/release-desktop.yml",
    status: "completed",
    conclusion: "failure",
  });
  const jobs = (conclusion: string) =>
    save("jobs", {
      total_count: 2,
      jobs: [
        { name: "Check desktop inputs", id: 12 },
        { name: "manifest", conclusion },
      ],
    });
  jobs("skipped");
  save("artifacts", {
    artifacts: [{ name: "desktop-starts-42", id: 3, expired: false }],
  });
  const recover = (action: string) =>
    run(["bash", "desktop-starts/recover.sh", action, "42"]);
  expect(recover("continue").stdout.toString().trim()).toBe(
    "api --method POST repos/stella/stella/actions/jobs/12/rerun",
  );
  expect(recover("drop").stdout.toString().trim()).toBe(
    "api --method DELETE repos/stella/stella/actions/artifacts/3",
  );
  jobs("failure");
  expect(recover("continue").exitCode).not.toBe(0);
  jobs("skipped");
  save("artifacts", { artifacts: [] });
  expect(recover("continue").exitCode).not.toBe(0);
});

test("the release alert names the platform, version and continuation command", () => {
  const { run, save, read, cwd } = fixture();
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/scheduled-run-alerts.yml", import.meta.url),
      "utf-8",
    ),
  );
  const step = workflowStepByName(
    workflowJobSteps(workflow, "notify"),
    "Name stopped desktop starts",
  );
  save("jobs", {
    jobs: [
      {
        name: "Desktop starts on macOS v1.2.4 / verdict",
        conclusion: "failure",
      },
      {
        name: "Desktop starts on Windows v1.2.4 / verdict",
        conclusion: "success",
      },
    ],
  });
  const result = run(["bash", "-c", String(step["run"])], {
    RUN_ID: "42",
    GH_RETRY_SCRIPT: path.join(cwd, "gh-retry.sh"),
    GITHUB_REPOSITORY: "stella/stella",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(read("output").trim()).toBe(
    "detail=Desktop starts failed on macOS v1.2.4. Continue with bash scripts/desktop-starts/recover.sh continue 42",
  );
});

const python = (code: string, ...args: string[]) =>
  Bun.spawnSync(["python3", "-c", code, ...args]);

// Windows resolves a bare program name in System32 before PATH and finds the
// WSL launcher there, so no script may start bash by its name alone.
const BARE_BASH = `
import ast, re, sys
bare = re.compile(r"(ba)?sh(\\.exe)?(\\s|$)")
for name in sys.argv[1:]:
    lines = set()
    for node in ast.walk(ast.parse(open(name).read())):
        if isinstance(node, (ast.List, ast.Tuple)):
            first = node.elts[:1]
        elif isinstance(node, ast.Call):
            first = node.args[:1]
        else:
            continue
        for item in first:
            if isinstance(item, ast.Constant) and isinstance(item.value, str) and bare.match(item.value):
                if isinstance(node, ast.Call) and not re.search("run|call|check_output|Popen|system", ast.unparse(node.func)):
                    continue
                lines.add(item.lineno)
    for line in sorted(lines):
        print(f"{name}:{line}")
`;

test("no desktop start script runs bash by its bare name", () => {
  const { cwd } = fixture();
  const bad = path.join(cwd, "bad.py");
  writeFileSync(
    bad,
    [
      "import shutil, subprocess",
      'subprocess.run(["bash", "retry.sh"])',
      'command = ("bash.exe", "retry.sh")',
      'subprocess.check_output("bash retry.sh", shell=True)',
      'shutil.which("bash")',
      'subprocess.run(["bashful"])',
    ].join("\n"),
  );
  expect(python(BARE_BASH, bad).stdout.toString().trim().split("\n")).toEqual([
    `${bad}:2`,
    `${bad}:3`,
    `${bad}:4`,
  ]);
  const scripts = [
    ...new Bun.Glob("*.py").scanSync({
      cwd: path.join(import.meta.dir, "desktop-starts"),
      absolute: true,
    }),
  ];
  expect(scripts.length).toBeGreaterThan(1);
  const checked = python(BARE_BASH, ...scripts);
  expect(checked.exitCode, checked.stderr.toString()).toBe(0);
  expect(checked.stdout.toString()).toBe("");
});

test("the bash Windows brings is passed over, and is no fallback", () => {
  const { cwd, run } = fixture();
  const brought = ["System32", "WindowsApps"].map((name) => {
    const directory = path.join(cwd, name);
    mkdirSync(directory);
    writeFileSync(path.join(directory, "bash"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    return directory;
  });
  const python3 = Bun.which("python3") ?? "python3";
  const served = (PATH: string) =>
    run([python3, "desktop-starts/assets.py", "served"], { PATH });
  const found = served([...brought, process.env["PATH"]].join(path.delimiter));
  expect(found.exitCode, found.stderr.toString()).toBe(0);
  expect(found.stdout.toString().trim()).toBe("1.2.3");

  const broken = python(
    'import sys; sys.path.insert(0, sys.argv[1]); import assets; assets.bash("retry.sh", "a\\nb")',
    path.join(cwd, "desktop-starts"),
  );
  expect(broken.stderr.toString()).toContain("A line break in an argument");

  const missing = served(brought.join(path.delimiter));
  expect(missing.exitCode).not.toBe(0);
  expect(missing.stderr.toString()).toContain(
    "No bash on PATH besides the one Windows brings",
  );
});
