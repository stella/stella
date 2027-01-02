import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveBetterleaks } from "./betterleaks";
import { PATCH_OPTIONS, readablePatch, scanPatch } from "./secret-scan";

const root = mkdtempSync(path.join(tmpdir(), "secret-scan-"));
afterAll(() => rmSync(root, { force: true, recursive: true }));

type File = { file: string; lines: string[] };

const patchOf = (files: File[]): Uint8Array =>
  Buffer.from(
    files
      .map(({ file, lines }) =>
        [
          `diff --git a/${file} b/${file}`,
          "new file mode 100644",
          "index 0000000..1111111",
          "--- /dev/null",
          `+++ b/${file}`,
          `@@ -0,0 +1,${String(lines.length)} @@`,
          ...lines.map((line) => `+${line}`),
          "",
        ].join("\n"),
      )
      .join(""),
  );

test("the push hook makes its patches with the shared options", () => {
  const hook = readFileSync(
    path.join(import.meta.dir, "check-pushed-secrets.sh"),
    "utf-8",
  );
  const options = /^patch_options=\(([^)]*)\)/mu.exec(hook)?.at(1);
  expect(options?.trim().split(/\s+/u)).toEqual(["-p", ...PATCH_OPTIONS]);
});

const addedBytes = (patch: Uint8Array) => readablePatch(patch).addedBytes;

describe("bytes a scan must read", () => {
  test("context lines do not end a hunk", () => {
    const patch = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,3 +1,3 @@",
      "-old",
      " keep",
      "+new",
      " last",
      "",
    ].join("\n");
    expect(addedBytes(Buffer.from(patch))).toBe("new\n".length);
  });

  test("added text counts, with its line ends", () => {
    expect(addedBytes(patchOf([{ file: "a.ts", lines: ["ab", "č"] }]))).toBe(6);
  });

  test("removed lines, and added lines that look like headers", () => {
    const patch = [
      "diff --git a/a.md b/a.md",
      "--- a/a.md",
      "+++ b/a.md",
      "@@ -1,2 +1,2 @@",
      "--- old",
      "-x",
      "+++ b/bun.lock",
      "+y",
      "@@ -9 +9 @@",
      "-z",
      "+z",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(addedBytes(Buffer.from(patch))).toBe(
      "++ b/bun.lock\n".length + "y\n".length + "z".length,
    );
  });

  test("files the scanner never reads do not count", () => {
    expect(addedBytes(patchOf([{ file: "x/a b.svg\t", lines: ["ab"] }]))).toBe(
      0,
    );
  });
});

describe("a scan that cannot be trusted is refused", () => {
  const patch = patchOf([{ file: "a.ts", lines: ["abc"] }]);
  const finding = {
    rule_id: "r",
    location: { path: "a.ts", start_line: 1, end_line: 1 },
  };
  const complete = { state: "complete", bytes_scanned: 4 };
  const withReport = (report: string, exit = 0) => {
    const scanner = path.join(mkdtempSync(path.join(root, "fake-")), "scanner");
    writeFileSync(
      scanner,
      `#!/bin/sh\ncat >/dev/null\ncat <<'REPORT'\n${report}\nREPORT\nexit ${String(exit)}\n`,
      { mode: 0o700 },
    );
    return scanPatch({ patch, scanner });
  };

  test("a complete report is read", () => {
    expect(
      withReport(JSON.stringify({ findings: null, scan: complete })).unwrap(),
    ).toEqual([]);
    expect(
      withReport(
        JSON.stringify({ findings: [finding], scan: complete }),
        42,
      ).unwrap(),
    ).toEqual([{ file: "a.ts", rule: "r", startLine: 1, endLine: 1 }]);
  });

  test.each([
    ["a scanner failure", "{}", 1, "exited with status 1"],
    ["text that is not JSON", "nope", 0, "cannot read"],
    ["a report without its scan", '{"findings":[]}', 0, "malformed"],
    [
      "a short read",
      JSON.stringify({ findings: [], scan: { ...complete, bytes_scanned: 3 } }),
      0,
      "read 3 of 4 added bytes",
    ],
    [
      "an unfinished scan",
      JSON.stringify({ findings: [], scan: { ...complete, state: "partial" } }),
      0,
      "(partial)",
    ],
    [
      "findings with a clean exit status",
      JSON.stringify({ findings: [finding], scan: complete }),
      0,
      "disagrees",
    ],
    [
      "a finding status without findings",
      JSON.stringify({ findings: [], scan: complete }),
      42,
      "disagrees",
    ],
  ])("%s", (_name, report, exit, message) => {
    const result = withReport(report, exit);
    expect(result.isErr() ? result.error.message : "passed").toContain(message);
  });
});

// The rules live in .betterleaks.toml and in the scanner, so only the real
// scanner can say what they match. Hosts without it skip these cases. Values
// are joined at run time: this file holds no text the scan would report.
const pinned = await resolveBetterleaks({
  download: () => {
    throw new Error("tests do not download the scanner");
  },
});
const PASSWORD = ["kT9vQ2x", "Lr7Wm"].join("");
const TOKEN = ["ghp_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL3oR6"].join("");
const REMOTE_HOST = "db.abc123.eu-central-1.rds.amazonaws.com:5432/app";

describe.skipIf(pinned.isErr())("what the configuration reports", () => {
  const filesWithFindings = (files: File[]): string[] =>
    scanPatch({ patch: patchOf(files), scanner: pinned.unwrap() })
      .unwrap()
      .map(({ file }) => file);
  const reports = (file: string, line: string) =>
    filesWithFindings([{ file, lines: [line] }]).length > 0;
  const url = (scheme: string, credentials: string, host: string) =>
    `url: "${scheme}://${credentials}@${host}"`;

  test.each([
    ["apps/api/src/a.ts", `const k = "${TOKEN}";`],
    ["apps/api/src/a.test.ts", `const k = "${TOKEN}";`],
    ["apps/api/src/__fixtures__/a.json", `"token": "${TOKEN}"`],
    ["apps/web/src/i18n/namespaces/cs/a.json", `"token": "${TOKEN}"`],
    ["i18n.lock", `  x/apiKey: ${TOKEN}`],
    ["bun.lock", `"a": ["a@https://x:${TOKEN}@npm.stll.app/a.tgz"],`],
    ["apps/api/src/a.ts", `const k = "stl_syn_${"aB3dE6gH9j".repeat(4)}xYz";`],
    ["apps/api/src/a.ts", `password: "${PASSWORD}",`],
    ["apps/api/src/a.test.ts", `password: "${PASSWORD}",`],
    ["deploy/a.env", `DB_PASSWORD=${PASSWORD}`],
    [
      "infra/prod/compose.yml",
      ["MINIO_ROOT_PASSWORD: minio", "admin"].join(""),
    ],
  ])("reports a secret in %s: %s", (file, line) => {
    expect(reports(file, line)).toBe(true);
  });

  test("a path holding the matched word is reported whole", () => {
    const file = `apps/${PASSWORD}/a.ts`;
    expect(
      filesWithFindings([{ file, lines: [`password: "${PASSWORD}",`] }]),
    ).toEqual([file]);
  });

  test("a renamed lockfile is read", () => {
    const patch = [
      "diff --git a/old/bun.lock b/new dir/bun.lock",
      "similarity index 90%",
      "rename from old/bun.lock",
      "rename to new dir/bun.lock",
      "--- a/old/bun.lock",
      "+++ b/new dir/bun.lock\t",
      "@@ -1 +1 @@",
      "-x",
      `+${TOKEN}`,
      "",
    ].join("\n");
    const findings = scanPatch({
      patch: Buffer.from(patch),
      scanner: pinned.unwrap(),
    }).unwrap();
    expect(findings.map(({ file }) => file)).toContain("new dir/bun.lock");
  });

  test("a lockfile is reported under its own name", () => {
    expect(
      new Set(filesWithFindings([{ file: "a/bun.lock", lines: [TOKEN] }])),
    ).toEqual(new Set(["a/bun.lock"]));
  });

  test.each([
    ["apps/api/src/a.test.ts", 'password: "A secure password 123!",'],
    ["docker-compose.yml", "POSTGRES_PASSWORD: postgres"],
    ["apps/web/src/i18n/namespaces/cs/a.json", '"password": "Heslo k účtu"'],
    ["apps/api/src/a.ts", `const k = "${TOKEN}"; // betterleaks:allow`],
    ["apps/api/src/a.ts", `const k = "${TOKEN}"; // gitleaks:allow`],
  ])("ignores a placeholder in %s: %s", (file, line) => {
    expect(reports(file, line)).toBe(false);
  });

  test.each([
    ["postgres", `owner:${PASSWORD}`, REMOTE_HOST],
    ["postgresql", `owner:${PASSWORD}`, REMOTE_HOST],
    ["rediss", `default:${PASSWORD}`, "cache.stll.app:6380"],
    ["redis", `:${PASSWORD}`, "10.0.4.12:6379"],
    ["mysql", `owner:${PASSWORD}`, "db.stll.app/app"],
    ["mongodb+srv", `owner:${PASSWORD}`, "db.stll.app/app"],
    ["amqps", `owner:${PASSWORD}`, "[2001:db8::1]:5671"],
    ["postgresql+psycopg2", `owner:${PASSWORD}`, REMOTE_HOST],
    ["amqp+ssl", `owner:${PASSWORD}`, REMOTE_HOST],
    ["postgres", `owner:$Tr0ng${PASSWORD}`, REMOTE_HOST],
    // A leading symbol, raw or percent-encoded, does not make a placeholder.
    ["postgres", `owner:%21${PASSWORD}`, REMOTE_HOST],
    ["postgres", `owner:%24${PASSWORD}`, REMOTE_HOST],
    ["postgres", `owner:{${PASSWORD}`, REMOTE_HOST],
    // A default password is only harmless on a local service.
    ["postgres", "postgres:postgres", REMOTE_HOST],
    ["postgres", "dev:dev", REMOTE_HOST],
    ["postgres", `owner:${PASSWORD}`, "db:5432/app"],
    ["postgres", `owner:${PASSWORD}`, "localhost:5432/app"],
    // Only the host decides, not text later in the URL.
    ["postgres", `owner:${PASSWORD}`, `${REMOTE_HOST}?from=a@localhost`],
    ["postgres", `owner:${PASSWORD}`, "db.example.com.stll.app/app"],
  ])("reports %s with %s at %s", (scheme, credentials, host) => {
    expect(reports("apps/api/src/a.ts", url(scheme, credentials, host))).toBe(
      true,
    );
  });

  test.each([
    ["postgres", "stella:stella", "127.0.0.1:5432/stella"],
    ["postgres", "stella:stella", "db:5432/app"],
    ["postgres", "admin:admin", "localhost:5432/app"],
    ["postgres", "user:password", "localhost:5432/app"],
    ["postgres", "user:pass", "host:5432/db"],
    ["redis", ":test", "redis:6379"],
    ["postgres", "postgres:postgres", "postgres:5432/stella"],
    ["postgres", "owner:$DB_PASSWORD", REMOTE_HOST],
    ["postgres", "owner:<password>", REMOTE_HOST],
    ["postgres", "owner:changeme", REMOTE_HOST],
    ["postgresql+psycopg2", "owner:<password>", REMOTE_HOST],
    ["postgresql+psycopg2", "postgres:postgres", "localhost:5432/app"],
    ["postgres", `owner:${PASSWORD}`, "db.example.internal:5432/app"],
    ["rediss", `user:${PASSWORD}`, "redis.example.test:6380"],
    ["postgres", "owner", REMOTE_HOST],
  ])("ignores %s with %s at %s", (scheme, credentials, host) => {
    expect(reports("apps/api/src/a.ts", url(scheme, credentials, host))).toBe(
      false,
    );
  });
});
