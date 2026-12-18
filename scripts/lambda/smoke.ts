import assert from "node:assert/strict";

import { sha256Hex } from "../../packages/sha256/src/node";

const readyScript = '<script>parent.postMessage({kind: "ready"}, "*")</script>';

type Smoke = {
  name: string;
  event: unknown;
  verify: (result: Record<string, unknown>) => void;
};
type Preview = Pick<Smoke, "name" | "verify"> & { document: string };
const previews: Preview[] = [
  {
    name: "ready",
    document: `<body><h1>Example</h1>${readyScript}`,
    verify: (result) => {
      assert.equal(result["readyFired"], true);
      assert.equal(result["blockedRequests"], 0);
    },
  },
  {
    name: "missing-ready",
    document: "<body><h1>Example without readiness</h1>",
    verify: (result) => assert.equal(result["readyFired"], false),
  },
  {
    name: "script-error",
    document: `<body><script>throw new Error("Preview example error")</script>${readyScript}`,
    verify: (result) =>
      assert.ok(
        Array.isArray(result["consoleErrors"]) &&
          result["consoleErrors"].some(
            (error: unknown) =>
              typeof error === "string" &&
              error.includes("Preview example error"),
          ),
      ),
  },
  {
    name: "blocked-request",
    document: `<body><img src="https://preview.invalid/example.png">${readyScript}`,
    verify: (result) =>
      assert.ok(
        typeof result["blockedRequests"] === "number" &&
          result["blockedRequests"] > 0,
      ),
  },
];

const skill = (): Smoke => {
  const zip = Bun.spawnSync([
    "python3",
    "-c",
    `
import sys, zipfile
with zipfile.ZipFile(sys.stdout.buffer, "w") as archive:
    archive.writestr("SKILL.md", "Example")
`,
  ]);
  assert.equal(zip.exitCode, 0);
  let uploaded = false;
  const store = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      key: Bun.file("/fixtures/key.pem"),
      cert: Bun.file("/fixtures/cert.pem"),
    },
    async fetch(request) {
      if (request.method === "GET") {
        return new Response(zip.stdout);
      }
      assert.equal(request.method, "PUT");
      const data = await request.bytes();
      uploaded = data[0] === 80 && data[1] === 75;
      return new Response(null);
    },
  });
  const url = store.url.href;
  return {
    name: "skill",
    event: {
      runId: crypto.randomUUID(),
      command: {
        argv: ["bun", "-e", 'await Bun.write("example.txt", "done")'],
        cwd: ".",
        timeoutMs: 5000,
      },
      workspaceGetUrl: null,
      workspacePutUrl: url,
      skill: {
        name: "example",
        getUrl: url,
        sha256: sha256Hex(zip.stdout),
      },
      egressProxyUrl: null,
    },
    verify(result) {
      assert.equal(result["outcome"], "exited");
      assert.equal(result["exitCode"], 0);
      assert.equal(uploaded, true);
      assert.deepEqual(
        Array.isArray(result["changedFiles"]) &&
          result["changedFiles"].map(
            (file: unknown) =>
              typeof file === "object" &&
              file !== null &&
              "path" in file &&
              file.path,
          ),
        ["example.txt"],
      );
    },
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCommand = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((part: unknown) => typeof part === "string");
const [app, command] = process.argv.slice(2);
assert.ok(app);
assert.equal(Bun.which("node"), null);
const cases: Smoke[] =
  app === "skill-runner"
    ? [skill()]
    : previews.map((preview): Smoke => ({
        name: preview.name,
        event: { document: preview.document, viewport: { width: 1200 } },
        verify(result) {
          assert.ok(
            typeof result["png"] === "string" &&
              result["png"].startsWith("iVBOR"),
          );
          preview.verify(result);
        },
      }));
cases.unshift({
  name: "invalid",
  event: { invalid: "fixture" },
  verify(result) {
    assert.deepEqual(result, {
      errorType: "Handler.Invocation",
      errorMessage: "Lambda handler failed",
    });
  },
});

const base = "/2018-06-01/runtime/invocation";
const timeoutMs = 15_000;
let active: Smoke | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const arm = () => {
  clearTimeout(timer);
  timer = setTimeout(
    () => assert.fail("Lambda exceeded the smoke deadline"),
    timeoutMs,
  );
};
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET") {
      assert.equal(path, `${base}/next`);
      assert.equal(active, undefined);
      active = cases.shift();
      if (!active) {
        process.exit(0);
      }
      return Response.json(active.event, {
        headers: { "Lambda-Runtime-Aws-Request-Id": active.name },
      });
    }
    assert.ok(active);
    assert.equal(request.method, "POST");
    assert.equal(
      path,
      `${base}/${active.name}/${active.name === "invalid" ? "error" : "response"}`,
    );
    const result: unknown = await request.json();
    assert.ok(isRecord(result));
    active.verify(result);
    process.stdout.write(`${app} passed ${active.name}\n`);
    active = undefined;
    arm();
    return new Response(null, { status: 202 });
  },
  error(error) {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exit(1);
  },
});
arm();
assert.ok(command);
const entrypoint: unknown = JSON.parse(command);
assert.ok(isCommand(entrypoint));
const runtime = Bun.spawn(entrypoint, {
  env: {
    ...process.env,
    AWS_LAMBDA_RUNTIME_API: api.url.host,
    NODE_EXTRA_CA_CERTS: "/fixtures/cert.pem",
    ...(app === "skill-runner" ? { AWS_ACCESS_KEY_ID: "fixture" } : {}),
  },
  stdout: "inherit",
  stderr: "inherit",
});
assert.fail(`Lambda runtime stopped with code ${await runtime.exited}`);
