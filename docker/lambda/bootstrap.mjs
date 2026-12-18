import assert from "node:assert/strict";

// The Lambda runtime API is local to this execution environment. Never follow
// redirects or retry a completion whose delivery status is unknown.
const address = process.env.AWS_LAMBDA_RUNTIME_API;
assert.ok(
  address && /^[a-zA-Z0-9.-]+:\d+$/.test(address),
  "Missing Lambda runtime address",
);
const runtime = `http://${address}/2018-06-01/runtime`;
const report = async (path, body) => {
  const reply = await fetch(`${runtime}/${path}`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  await reply.body?.cancel();
  assert.ok(reply.ok, `Lambda completion failed with HTTP ${reply.status}`);
};

// Events may contain signed URLs or document contents. Keep exceptions out of
// both the runtime response and the platform's uncaught exception logs.
const failure = (errorType) =>
  JSON.stringify({ errorType, errorMessage: "Lambda handler failed" });
const load = async () => {
  try {
    const { handler } = await import("./handler.mjs");
    assert.equal(typeof handler, "function");
    return handler;
  } catch {
    await report("init/error", failure("Runtime.Initialization"));
    process.exit(1);
  }
};

const handler = await load();
for (;;) {
  // AWS freezes idle workers during this long poll. A socket idle deadline
  // would turn an ordinary quiet period into a runtime failure.
  const event = await fetch(`${runtime}/invocation/next`, {
    redirect: "error",
    timeout: false,
  });
  assert.equal(event.status, 200);
  const id = event.headers.get("lambda-runtime-aws-request-id");
  assert.ok(id && /^[a-zA-Z0-9_-]+$/.test(id), "Invalid Lambda request ID");
  const trace = event.headers.get("lambda-runtime-trace-id");
  if (trace) process.env._X_AMZN_TRACE_ID = trace;
  else delete process.env._X_AMZN_TRACE_ID;
  const path = `invocation/${id}`;
  let body;
  try {
    body = JSON.stringify(await handler(await event.json()));
    assert.ok(body);
  } catch {
    await report(`${path}/error`, failure("Handler.Invocation"));
    continue;
  }
  await report(`${path}/response`, body);
}
