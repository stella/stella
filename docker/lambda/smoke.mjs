import assert from "node:assert/strict";
const readyScript = '<script>parent.postMessage({kind: "ready"}, "*")</script>';

const previews = [
  {
    name: "ready",
    document: "<body><h1>Example</h1>" + readyScript,
    verify: (result) => {
      assert.equal(result.readyFired, true);
      assert.equal(result.blockedRequests, 0);
    },
  },
  {
    name: "missing-ready",
    document: "<body><h1>Example without readiness</h1>",
    verify: (result) => assert.equal(result.readyFired, false),
  },
  {
    name: "script-error",
    document:
      '<body><script>throw new Error("Preview example error")</script>' +
      readyScript,
    verify: (result) =>
      assert.ok(
        result.consoleErrors.some((error) =>
          error.includes("Preview example error"),
        ),
      ),
  },
  {
    name: "blocked-request",
    document:
      '<body><img src="https://preview.invalid/example.png">' + readyScript,
    verify: (result) => assert.ok(result.blockedRequests > 0),
  },
];

const skill = () => {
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
      if (request.method === "GET") return new Response(zip.stdout);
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
        sha256: new Bun.CryptoHasher("sha256").update(zip.stdout).digest("hex"),
      },
      egressProxyUrl: null,
    },
    verify(result) {
      assert.equal(result.outcome, "exited");
      assert.equal(result.exitCode, 0);
      assert.equal(uploaded, true);
      assert.deepEqual(
        result.changedFiles.map((file) => file.path),
        ["example.txt"],
      );
    },
  };
};

const [, , app, command] = process.argv;
assert.equal(Bun.which("node"), null);
const cases =
  app === "skill-runner"
    ? [skill()]
    : previews.map((preview) => ({
        name: preview.name,
        event: { document: preview.document, viewport: { width: 1200 } },
        verify(result) {
          assert.ok(result.png.startsWith("iVBOR"));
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
const timeoutMs = 15000;
let active;
let timer;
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
      assert.equal(path, base + "/next");
      assert.equal(active, undefined);
      active = cases.shift();
      if (!active) process.exit(0);
      return Response.json(active.event, {
        headers: { "Lambda-Runtime-Aws-Request-Id": active.name },
      });
    }
    assert.equal(request.method, "POST");
    assert.equal(
      path,
      base +
        "/" +
        active.name +
        (active.name === "invalid" ? "/error" : "/response"),
    );
    active.verify(await request.json());
    process.stdout.write(app + " passed " + active.name + "\n");
    active = undefined;
    arm();
    return new Response(null, { status: 202 });
  },
  error(error) {
    process.stderr.write(error.stack + "\n");
    process.exit(1);
  },
});
arm();
const runtime = Bun.spawn(JSON.parse(command), {
  env: {
    ...process.env,
    AWS_LAMBDA_RUNTIME_API: "127.0.0.1:" + api.port,
    NODE_EXTRA_CA_CERTS: "/fixtures/cert.pem",
    ...(app === "skill-runner" ? { AWS_ACCESS_KEY_ID: "fixture" } : {}),
  },
  stdout: "inherit",
  stderr: "inherit",
});
assert.fail("Lambda runtime stopped with code " + (await runtime.exited));
