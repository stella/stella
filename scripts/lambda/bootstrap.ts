import assert from "node:assert/strict";

// The Lambda runtime API is local to this execution environment. Never follow
// redirects or retry a completion whose delivery status is unknown.
const address = process.env["AWS_LAMBDA_RUNTIME_API"];
assert.ok(
  address && /^[a-zA-Z0-9.-]+:\d+$/u.test(address),
  "Missing Lambda runtime address",
);
const runtime = `http://${address}/2018-06-01/runtime`;
const exchange = async (
  request: { type: "next" } | { type: "report"; path: string; body: string },
) => {
  // AWS freezes idle workers during the local long poll. A socket idle deadline
  // would turn an ordinary quiet period into a runtime failure.
  const path = request.type === "next" ? "invocation/next" : request.path;
  // oxlint-disable-next-line require-polite-publisher-fetch/require-polite-publisher-fetch -- private Lambda runtime IPC, no publisher or external URLs
  return await fetch(
    `${runtime}/${path}`,
    request.type === "next"
      ? { redirect: "error", timeout: false }
      : {
          method: "POST",
          body: request.body,
          headers: { "content-type": "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        },
  );
};
const report = async (path: string, body: string) => {
  const reply = await exchange({ type: "report", path, body });
  await reply.body?.cancel();
  assert.ok(reply.ok, `Lambda completion failed with HTTP ${reply.status}`);
};

// Events may contain signed URLs or document contents. Keep exceptions out of
// both the runtime response and the platform's uncaught exception logs.
const failure = (errorType: string) =>
  JSON.stringify({ errorType, errorMessage: "Lambda handler failed" });
const isHandler = (
  value: unknown,
): value is (event: unknown) => Promise<unknown> => typeof value === "function";
const load = async () => {
  try {
    const bundle = "./handler.mjs";
    const loaded: unknown = await import(bundle);
    assert.ok(
      typeof loaded === "object" &&
        loaded !== null &&
        "handler" in loaded &&
        isHandler(loaded.handler),
    );
    return loaded.handler;
  } catch {
    await report("init/error", failure("Runtime.Initialization"));
    return process.exit(1);
  }
};

const handler = await load();
for (;;) {
  const event = await exchange({ type: "next" });
  assert.equal(event.status, 200);
  const id = event.headers.get("lambda-runtime-aws-request-id");
  assert.ok(id && /^[a-zA-Z0-9_-]+$/u.test(id), "Invalid Lambda request ID");
  const trace = event.headers.get("lambda-runtime-trace-id");
  if (trace) {
    process.env["_X_AMZN_TRACE_ID"] = trace;
  } else {
    delete process.env["_X_AMZN_TRACE_ID"];
  }
  const path = `invocation/${id}`;
  let body: string | undefined;
  try {
    body = JSON.stringify(await handler(await event.json()));
    assert.ok(body);
  } catch {
    await report(`${path}/error`, failure("Handler.Invocation"));
    continue;
  }
  await report(`${path}/response`, body);
}
