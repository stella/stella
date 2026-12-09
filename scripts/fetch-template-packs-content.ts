// Fill the template-pack content in an image build context that has none.
//
// A checkout with its submodules (CI, local builds) already carries the
// content, and this does nothing. A repository clone without submodules
// (Railway's GitHub builds) has an empty directory: fetch the commit that
// packages/template-packs/content.ref pins (CI keeps it equal to the
// submodule's gitlink) from the URL in .gitmodules, and refuse anything but
// exactly that commit. The image's runtime-asset smoke still checks that the
// catalogue is complete. Runs before any install, so it imports nothing.
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CONTENT_DIR = "packages/template-packs/content";
const PIN_FILE = "packages/template-packs/content.ref";
const COMMIT = /^[0-9a-f]{40}$/u;

const fail = (message: string): never => {
  console.error(`ERROR: ${message}`);
  return process.exit(1);
};

const run = (command: readonly string[], cwd = process.cwd()) => {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" },
    stdout: "pipe",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    fail(`${command.join(" ")} exited with ${String(result.exitCode)}`);
  }
  return result.stdout;
};

const hasGit = () =>
  Bun.spawnSync(["git", "--version"], { stdout: "ignore", stderr: "ignore" })
    .exitCode === 0;

// A submodule's own .git file is not content.
if (
  existsSync(CONTENT_DIR) &&
  readdirSync(CONTENT_DIR).some((entry) => entry !== ".git")
) {
  process.exit(0);
}

const pin = readFileSync(PIN_FILE, "utf-8").trim();
if (!COMMIT.test(pin)) {
  fail(`${PIN_FILE} must hold one full lowercase commit SHA`);
}

if (!hasGit()) {
  run(["apt-get", "update", "-qq"]);
  run([
    "apt-get",
    "install",
    "-y",
    "-qq",
    "--no-install-recommends",
    "ca-certificates",
    "git",
  ]);
  rmSync("/var/lib/apt/lists", { recursive: true, force: true });
}

const url = new TextDecoder()
  .decode(
    run([
      "git",
      "config",
      "--file",
      ".gitmodules",
      "--get",
      `submodule.${CONTENT_DIR}.url`,
    ]),
  )
  .trim();
if (!url.startsWith("https://github.com/")) {
  fail(`.gitmodules must name an https://github.com/ URL for ${CONTENT_DIR}`);
}

const work = mkdtempSync(path.join(tmpdir(), "template-packs-"));
try {
  run(["git", "init", "-q"], work);
  run(["git", "fetch", "-q", "--depth", "1", url, pin], work);
  const fetched = new TextDecoder()
    .decode(run(["git", "rev-parse", "FETCH_HEAD^{commit}"], work))
    .trim();
  if (fetched !== pin) {
    fail(`fetched ${fetched} for ${CONTENT_DIR}, expected ${pin}`);
  }
  run(["mkdir", "-p", CONTENT_DIR]);
  const archive = path.join(work, "content.tar");
  run(["git", "archive", "--output", archive, fetched], work);
  run(["tar", "-x", "-f", archive, "-C", CONTENT_DIR]);
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`Fetched ${CONTENT_DIR} at ${pin}.`);
