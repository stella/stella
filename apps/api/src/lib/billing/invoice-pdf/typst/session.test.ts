import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { TYPST_INPUT_FILE_PATHS } from "@stll/invoicing/print-layout";
import {
  TYPST_RENDER_LIMITS,
  TYPST_SESSION_OPTIONS,
} from "@stll/invoicing/print-session";
import type {
  TypstRenderLimits,
  TypstRenderRequest,
  TypstSession,
  TypstSessionOptions,
} from "@stll/invoicing/print-session";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestState } from "@stll/test-state";

import { RUNTIME_WORKER_FILES } from "@/api/lib/runtime-worker-path";

import { openTypstSession } from "./renderer-host";

const MIB = 1024 * 1024;
const state = createTestState({ file: import.meta.path, config: {} });
// timeout: Worker startup instantiates WASM and fonts; the render limits under
// test are much shorter than this per-test bound.
setDefaultTimeout(60_000);
// Never finishes: 10^10 iterations of the Typst interpreter.
const ENDLESS =
  "#let n = 0\n#for i in range(100000) { for j in range(100000) { n += 1 } }\n#n";

const request = (template: string): TypstRenderRequest => ({
  template,
  inputs: {},
  files: {},
  format: "pdf",
});

const sessions: { close: () => Promise<void> }[] = [];
const session = (
  limits: Partial<TypstRenderLimits> = {},
  options: TypstSessionOptions = TYPST_SESSION_OPTIONS,
) => {
  const opened = openTypstSession(
    { ...TYPST_RENDER_LIMITS, ...limits },
    options,
  );
  sessions.push(opened);
  return opened;
};

afterAll(async () => {
  await Promise.all(sessions.map(async (opened) => opened.close()));
});

// Waits for renderer processes the test stopped to exit.
const untilExited = async (opened: TypstSession, exited: number) => {
  await waitForExternalState({
    description: `${String(exited)} renderer processes exit`,
    read: () => opened.renderers().exited >= exited,
  });
};

const pdfHeader = (bytes: Uint8Array) =>
  new TextDecoder().decode(bytes.subarray(0, 5));

describe("sandboxed Typst rendering of an untrusted template", () => {
  const shared = session();

  test("renders a benign template to a PDF", async () => {
    const outcome = await shared.render(request("Hello"));
    expect(outcome.status).toBe("rendered");
    if (outcome.status === "rendered") {
      expect(pdfHeader(outcome.bytes)).toBe("%PDF-");
    }
  });

  test("a template cannot read files outside its inputs", async () => {
    const outcome = await shared.render(request('#read("data.json")'));
    expect(outcome).toMatchObject({
      status: "rejected",
      reason: "diagnostics",
    });
  });

  test("a template reads the input files it is given", async () => {
    const logo = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"><rect width="4" height="2"/></svg>',
    );
    const outcome = await shared.render({
      ...request(
        `#image("${TYPST_INPUT_FILE_PATHS.sellerLogo}", format: "svg", width: 1cm)`,
      ),
      files: { [TYPST_INPUT_FILE_PATHS.sellerLogo]: logo },
    });
    expect(outcome.status).toBe("rendered");
  });

  test("Typst itself rejects unbounded recursion and obvious infinite loops", async () => {
    for (const template of ["#let f(x) = f(x + 1)\n#f(0)", "#while true {}"]) {
      const outcome = await shared.render(request(template));
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: "diagnostics",
      });
    }
  });

  test("kills a render that runs past the time limit", async () => {
    const bounded = session({ timeoutMs: 2000 }); // timeout under test
    const outcome = await bounded.render(request(ENDLESS));
    expect(outcome).toMatchObject({ status: "rejected", reason: "timeout" });
    // The outcome is returned only after the renderer process exited, so
    // nothing keeps running the template.
    expect(bounded.renderers()).toMatchObject({ started: 1, exited: 1 });
  });

  test("kills a render that grows memory past the limit", async () => {
    const bounded = session({
      maxMemoryGrowthBytes: 128 * MIB,
      timeoutMs: 20_000,
    });
    const outcome = await bounded.render(
      request(
        "#let a = ()\n#for i in range(40000000) { a.push(str(i)) }\n#a.len()",
      ),
    );
    expect(outcome).toMatchObject({ status: "rejected", reason: "memory" });
    expect(bounded.renderers()).toMatchObject({ started: 1, exited: 1 });
  });

  test("refuses output larger than the limit", async () => {
    const bounded = session({ maxOutputBytes: 256 * 1024 });
    const outcome = await bounded.render(
      request("#for i in range(200) [#lorem(400) #pagebreak()]"),
    );
    expect(outcome).toMatchObject({
      status: "rejected",
      reason: "output-too-large",
    });
  });

  test("refuses oversized templates and inputs before starting work", async () => {
    const bounded = session({ maxTemplateBytes: 64, maxInputBytes: 64 });
    expect(await bounded.render(request("x".repeat(65)))).toMatchObject({
      status: "rejected",
      reason: "template-too-large",
    });
    expect(
      await bounded.render({
        template: "#sys.inputs.data",
        inputs: { data: "y".repeat(65) },
        files: {},
        format: "pdf",
      }),
    ).toMatchObject({ status: "rejected", reason: "input-too-large" });
    expect(
      await bounded.render({
        ...request("x"),
        files: { [TYPST_INPUT_FILE_PATHS.sellerLogo]: new Uint8Array(65) },
      }),
    ).toMatchObject({ status: "rejected", reason: "input-too-large" });
  });

  test("a session keeps rendering after a killed renderer", async () => {
    const bounded = session({ timeoutMs: 3000 });
    const killed = await bounded.render(request(ENDLESS));
    expect(killed).toMatchObject({ status: "rejected", reason: "timeout" });
    const next = await bounded.render(request("After"));
    expect(next.status).toBe("rendered");
    expect(bounded.renderers()).toMatchObject({ started: 2, exited: 1 });
    await bounded.close();
    expect(bounded.renderers()).toMatchObject({ started: 2, exited: 2 });
  });

  test("a renderer that exits while idle is replaced for the next render", async () => {
    const opened = session();
    expect((await opened.render(request("First"))).status).toBe("rendered");
    const { pid } = opened.renderers();
    expect(pid).not.toBeNull();
    process.kill(pid ?? 0, "SIGKILL");
    await untilExited(opened, 1);
    expect((await opened.render(request("Second"))).status).toBe("rendered");
    expect(opened.renderers()).toMatchObject({ started: 2, exited: 1 });
  });

  test("an idle renderer exits after the idle limit and starts again on demand", async () => {
    const opened = session({}, { idleExitMs: 100 });
    expect((await opened.render(request("First"))).status).toBe("rendered");
    await untilExited(opened, 1);
    expect(opened.renderers()).toEqual({ started: 1, exited: 1, pid: null });
    expect((await opened.render(request("Second"))).status).toBe("rendered");
    expect(opened.renderers()).toMatchObject({ started: 2, exited: 1 });
  });
});

describe("a renderer that cannot start", () => {
  test("reports how it exited and what it wrote to stderr", async () => {
    // A runtime worker directory without the renderer bundle: the image
    // layout a missing build step leaves behind.
    const emptyWorkers = await mkdtemp(path.join(tmpdir(), "typst-workers-"));
    try {
      state.setEnv("STELLA_WORKER_DIR", emptyWorkers);
      const opened = session();
      const outcome = await opened.render(request("Hello"));
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: "crashed",
        exit: { stage: "start", exitCode: 1, signalCode: null },
      });
      const diagnostics =
        outcome.status === "rejected" ? outcome.diagnostics : [];
      expect(diagnostics.at(0)).toBe(
        "The Typst renderer exited before it was ready (start_exit_1)",
      );
      expect(diagnostics.at(1)).toContain(RUNTIME_WORKER_FILES.typstRenderer);
      expect(opened.renderers()).toMatchObject({ started: 1, exited: 1 });
    } finally {
      await rm(emptyWorkers, { recursive: true, force: true });
    }
  });
});
