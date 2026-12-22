import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import * as v from "valibot";

import { respondToMcpLifecycle } from "../tests/mcp-test-lifecycle.js";
import {
  resolveEffectiveGrants,
  scopeGranted,
  scopePreflightFailure,
} from "./auth/command-scopes.js";
import { CLI_IDENTITY_SCOPES } from "./auth/constants.js";
import { parseScopesFlag } from "./auth/scopes.js";
import {
  bindCapabilityCatalog,
  boundCapabilityCatalog,
} from "./capability-catalog-session.js";
import type { Context } from "./context.js";
import {
  MODEL_RUN_CAP_CODES,
  type ModelRunCapCode,
} from "./generated/mcp-contract.js";
import { EXIT_CODES } from "./mcp-constants.js";
import type { FlagSpec, LeafCommandSpec } from "./route-types.js";
import {
  approvalReRunHint,
  buildArgsFromFlags,
  classifyToolError,
  errorEnvelope,
  flagKey,
  flagValueProvided,
  parseInputObject,
  parsePayload,
  requestIdLine,
  reservedFlagUsageError,
  runLeafCommand,
  streamOrRenderAllPages,
  toolErrorLines,
} from "./run-leaf-command.js";
import { commandUnavailableMessage } from "./unavailable-command.js";

const specWith = (flags: readonly FlagSpec[]): LeafCommandSpec => ({
  commandPath: ["x", "y"],
  toolName: "x",
  flags,
  inputOnly: [],
  paginated: false,
  followable: true,
  windowedText: false,
  destructive: false,
  inputSchema: { type: "object", properties: {} },
});

const stringFlag = (prop: string, required = false): FlagSpec => ({
  flag: `--${prop.replace(/_/gu, "-")}`,
  prop,
  kind: "string",
  required,
  repeatable: false,
});

const arrayFlag = (prop: string): FlagSpec => ({
  flag: `--${prop.replace(/_/gu, "-")}`,
  prop,
  kind: "string-array",
  required: false,
  repeatable: true,
});

describe("flagValueProvided", () => {
  test("scalar flags are provided iff not undefined (including empty string)", () => {
    expect(flagValueProvided(stringFlag("name"), undefined)).toBe(false);
    expect(flagValueProvided(stringFlag("name"), "Ada")).toBe(true);
    expect(flagValueProvided(stringFlag("name"), "")).toBe(true);
  });

  test("an omitted variadic ([]) is treated as not provided", () => {
    // Stricli parses an omitted optional variadic flag to [], and the CLI
    // cannot pass an explicit empty array, so [] always means "left off".
    expect(flagValueProvided(arrayFlag("assignee_ids"), [])).toBe(false);
    expect(flagValueProvided(arrayFlag("assignee_ids"), ["u1"])).toBe(true);
  });
});

describe("buildArgsFromFlags variadic/--input overlay", () => {
  test("an omitted variadic flag does not overwrite a base array", async () => {
    const spec = specWith([arrayFlag("assignee_ids")]);
    const result = await buildArgsFromFlags(
      spec,
      { [flagKey({ flag: "--assignee-ids" })]: [] },
      { assignee_ids: ["from-input"] },
    );
    expect(result).toEqual({
      ok: true,
      args: { assignee_ids: ["from-input"] },
    });
  });

  test("a supplied variadic flag overlays the base array", async () => {
    const spec = specWith([arrayFlag("assignee_ids")]);
    const result = await buildArgsFromFlags(
      spec,
      { [flagKey({ flag: "--assignee-ids" })]: ["from-flag"] },
      { assignee_ids: ["from-input"] },
    );
    expect(result).toEqual({ ok: true, args: { assignee_ids: ["from-flag"] } });
  });
});

describe("buildArgsFromFlags (S3)", () => {
  test("nullable-string literal `null` clears to JSON null", async () => {
    const spec = specWith([
      {
        flag: "--first-name",
        prop: "first_name",
        kind: "nullable-string",
        required: false,
        repeatable: false,
      },
    ]);
    const result = await buildArgsFromFlags(spec, {
      [flagKey({ flag: "--first-name" })]: "null",
    });
    expect(result).toEqual({ ok: true, args: { first_name: null } });
  });

  test("nullable-string keeps a real string value", async () => {
    const spec = specWith([
      {
        flag: "--first-name",
        prop: "first_name",
        kind: "nullable-string",
        required: false,
        repeatable: false,
      },
    ]);
    const result = await buildArgsFromFlags(spec, { firstName: "Ada" });
    expect(result).toEqual({ ok: true, args: { first_name: "Ada" } });
  });

  test("enum spelling reaches the shared server normalizer", async () => {
    const spec = specWith([
      {
        flag: "--type",
        prop: "type",
        kind: "enum",
        enum: ["person", "org"],
        required: false,
        repeatable: false,
      },
    ]);
    expect(await buildArgsFromFlags(spec, { type: " PERSON " })).toEqual({
      ok: true,
      args: { type: " PERSON " },
    });
  });

  test("int enforces min/max and accepts a negative parsed via `=`", async () => {
    const spec = specWith([
      {
        flag: "--padding",
        prop: "padding",
        kind: "int",
        min: 1,
        max: 6,
        required: false,
        repeatable: false,
      },
    ]);
    expect((await buildArgsFromFlags(spec, { padding: "9" })).ok).toBe(false);
    // A negative value is parsed (not rejected as non-int) then min-checked.
    const neg = await buildArgsFromFlags(spec, { padding: "-5" });
    expect(neg.ok).toBe(false);
    if (!neg.ok) {
      expect(neg.message).toContain(">= 1");
    }
    expect(await buildArgsFromFlags(spec, { padding: "3" })).toEqual({
      ok: true,
      args: { padding: 3 },
    });
  });

  test("numeric clamp flags pass out-of-range numbers through to the server", async () => {
    const intSpec = specWith([
      {
        flag: "--max-chars",
        prop: "max_chars",
        kind: "int",
        min: 1,
        max: 8000,
        range: "clamp",
        required: false,
        repeatable: false,
      },
    ]);
    expect(await buildArgsFromFlags(intSpec, { maxChars: "9000" })).toEqual({
      ok: true,
      args: { max_chars: 9000 },
    });

    const numberSpec = specWith([
      {
        flag: "--limit",
        prop: "limit",
        kind: "number",
        min: 1,
        max: 10,
        range: "clamp",
        required: false,
        repeatable: false,
      },
    ]);
    expect(await buildArgsFromFlags(numberSpec, { limit: "11.5" })).toEqual({
      ok: true,
      args: { limit: 11.5 },
    });
  });

  test("localized numeric spelling reaches the shared server normalizer", async () => {
    const spec = specWith([
      {
        flag: "--amount",
        prop: "amount",
        kind: "number",
        required: false,
        repeatable: false,
      },
    ]);
    expect(await buildArgsFromFlags(spec, { amount: "1 234,50" })).toEqual({
      ok: true,
      args: { amount: "1 234,50" },
    });
  });

  test.each(["", "12junk", "1e3", "0x10", " 1"])(
    "leaves unresolved numeric spelling %j for server validation",
    async (raw) => {
      const spec = specWith([
        {
          flag: "--amount",
          prop: "amount",
          kind: "number",
          required: false,
          repeatable: false,
        },
      ]);
      expect(await buildArgsFromFlags(spec, { amount: raw })).toEqual({
        ok: true,
        args: { amount: raw },
      });
    },
  );

  test("refuses an unsafe integer flag before server normalization can round it", async () => {
    const spec = specWith([
      {
        flag: "--count",
        prop: "count",
        kind: "int",
        required: false,
        repeatable: false,
      },
    ]);
    expect(
      await buildArgsFromFlags(spec, { count: "9007199254740992" }),
    ).toEqual({ ok: false, message: "--count expects a safe integer" });
  });

  test("repeatable arrays accumulate without comma-splitting", async () => {
    const spec = specWith([
      {
        flag: "--tag",
        prop: "tags",
        kind: "string-array",
        required: false,
        repeatable: true,
      },
    ]);
    const result = await buildArgsFromFlags(spec, { tag: ["a", "b"] });
    expect(result).toEqual({ ok: true, args: { tags: ["a", "b"] } });
  });

  test("a missing required flag is a usage error", async () => {
    const spec = specWith([stringFlag("matter_id", true)]);
    const result = await buildArgsFromFlags(spec, {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("--matter-id");
    }
  });

  test("a leading literal @ is escaped as @@", async () => {
    const spec = specWith([stringFlag("name")]);
    const result = await buildArgsFromFlags(spec, { name: "@@handle" });
    expect(result).toEqual({ ok: true, args: { name: "@handle" } });
  });

  test("flags overlay onto a --input base; an explicit flag wins over the same path", async () => {
    const spec = specWith([stringFlag("name")]);
    const base = { name: "fromJson", keep: 1 };
    const result = await buildArgsFromFlags(spec, { name: "fromFlag" }, base);
    // The flag overrides the JSON's `name`; the JSON's other keys survive.
    expect(result).toEqual({ ok: true, args: { name: "fromFlag", keep: 1 } });
  });

  test("a required flag is satisfied by the --input base when the flag is unset", async () => {
    const spec = specWith([stringFlag("matter_id", true)]);
    const result = await buildArgsFromFlags(spec, {}, { matter_id: "m1" });
    expect(result).toEqual({ ok: true, args: { matter_id: "m1" } });
  });

  test("a required flag absent from both flags and the --input base still errors", async () => {
    const spec = specWith([stringFlag("matter_id", true)]);
    const result = await buildArgsFromFlags(spec, {}, { other: "x" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("--matter-id");
    }
  });
});

describe("parsePayload", () => {
  const textResult = (payload: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  });

  test("unwraps a capability executor `result` envelope", () => {
    const page = { items: [{ id: "a" }], nextCursor: "c1" };
    expect(parsePayload(textResult({ result: page }))).toEqual(page);
    expect(parsePayload(textResult({ result: [1, 2] }))).toEqual([1, 2]);
  });

  test("leaves a payload with other keys beside `result` whole", () => {
    const payload = { result: "ok", receipt: "r1" };
    expect(parsePayload(textResult(payload))).toEqual(payload);
  });
});

describe("classifyToolError: structured envelope -> exit map (S4)", () => {
  const envelope = (code: string): unknown => ({
    error: { code, message: `msg for ${code}` },
  });

  test("an unknown envelope code falls to the server class", () => {
    expect(classifyToolError(envelope("some_new_code"))).toBe(
      EXIT_CODES.server,
    );
  });

  test("legacy bare `code` (no envelope) still upgrades feature_disabled to 5", () => {
    expect(
      classifyToolError({ code: "feature_disabled", message: "disabled" }),
    ).toBe(EXIT_CODES.featureDisabled);
    // Any other legacy bare code stays at the server class.
    expect(classifyToolError({ code: "not_found" })).toBe(EXIT_CODES.server);
  });

  test("a plain-text (non-record) error is the server class", () => {
    expect(classifyToolError("boom")).toBe(EXIT_CODES.server);
    expect(classifyToolError(undefined)).toBe(EXIT_CODES.server);
  });
});

describe("approvalReRunHint: two-phase handshake affordance", () => {
  const phaseOne = {
    channel: "email",
    status: "approval_required",
    confirmation_token: "tok-123",
  };

  test("returns the re-run hint on a TTY for an approval_required token", () => {
    expect(approvalReRunHint({ isTTY: true, payload: phaseOne })).toBe(
      "To approve after human review: re-run with --confirmation-token tok-123",
    );
  });

  test("is suppressed off a TTY (the token is already on stdout)", () => {
    expect(approvalReRunHint({ isTTY: false, payload: phaseOne })).toBeNull();
  });

  test("does not fire for a non-handshake or tokenless response", () => {
    expect(
      approvalReRunHint({ isTTY: true, payload: { status: "sent" } }),
    ).toBeNull();
    expect(
      approvalReRunHint({
        isTTY: true,
        payload: { status: "approval_required" },
      }),
    ).toBeNull();
  });
});

describe("reservedFlagUsageError (spec 049 review)", () => {
  test("a non-integer --limit is a usage error naming the flag", () => {
    expect(reservedFlagUsageError({ limit: "abc" })).toContain("--limit");
    expect(reservedFlagUsageError({ limit: "-3" })).toContain("--limit");
    expect(reservedFlagUsageError({ limit: "0" })).toContain("--limit");
    expect(reservedFlagUsageError({ limit: "25" })).toBeNull();
  });

  test.each([
    "12junk",
    "",
    " 1",
    "1 ",
    "1e3",
    "0x10",
    "-0",
    "9007199254740992",
  ])("refuses the noncanonical pagination token %j", (limit) => {
    expect(reservedFlagUsageError({ limit })).toContain("--limit");
  });

  test("an unknown --output value is a usage error naming the flag", () => {
    expect(reservedFlagUsageError({ output: "yaml" })).toContain("--output");
    expect(reservedFlagUsageError({ output: "json" })).toBeNull();
    expect(reservedFlagUsageError({ output: "table" })).toBeNull();
    expect(reservedFlagUsageError({ output: "jsonl" })).toBeNull();
    expect(reservedFlagUsageError({})).toBeNull();
  });
});

// --- confirm passthrough: prompt-and-retry on confirmation_required ----------

const CONFIRMATION_REQUIRED_BODY = {
  error: {
    code: "confirmation_required",
    message: "Capability x is irreversible and was called without confirmation",
    hint: "Confirm with the human user, then retry with confirm: true.",
  },
};

type RecordedCall = { name: string; args: Record<string, unknown> };

/**
 * In-process MCP endpoint: phase 1 (no `confirm`) answers the
 * `confirmation_required` envelope; a call carrying `confirm: true` succeeds.
 */
const startConfirmGateServer = () => {
  const calls: RecordedCall[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET") {
        return new Response(null, { status: 405 });
      }
      const body: {
        method?: string;
        params: { name: string; arguments?: Record<string, unknown> };
      } = JSON.parse(await req.text());
      const lifecycle = respondToMcpLifecycle(body);
      if (lifecycle !== null) {
        return lifecycle;
      }
      const args = body.params.arguments ?? {};
      calls.push({ name: body.params.name, args });
      const confirmed = args["confirm"] === true;
      const result = confirmed
        ? {
            content: [{ type: "text", text: JSON.stringify({ done: true }) }],
          }
        : {
            content: [
              {
                type: "text",
                text: JSON.stringify(CONFIRMATION_REQUIRED_BODY),
              },
            ],
            isError: true,
          };
      return Response.json({ jsonrpc: "2.0", id: 1, result });
    },
  });
  return {
    calls,
    url: server.url.origin,
    stop: () => {
      void server.stop(true);
    },
  };
};

test("saves a native tool's delivered file and prints its response", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "stella-native-download-"),
  );
  const destination = path.join(directory, "reformatted.docx");
  const server = Bun.serve({
    port: 0,
    async fetch(request, serving) {
      if (new URL(request.url).pathname === "/delivery") {
        return new Response("rendered file");
      }
      if (request.method === "GET") {
        return new Response(null, { status: 405 });
      }
      const requestBody = v.parse(
        v.object({
          method: v.exactOptional(v.string()),
          id: v.exactOptional(v.union([v.string(), v.number()])),
        }),
        await request.json(),
      );
      const lifecycle = respondToMcpLifecycle(requestBody);
      if (lifecycle !== null) {
        return lifecycle;
      }
      const structuredContent = {
        download: {
          downloadUrl: new URL("/delivery", serving.url).toString(),
          fileName: "reformatted.docx",
        },
        note: { numbering: "keep_source" },
      };
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        },
      });
    },
  });
  try {
    const tty = makeTtyContext({
      serverUrl: server.url.origin,
      stdinData: "",
      isTTY: false,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { save: destination, json: true },
      spec: {
        ...specWith([]),
        commandPath: ["template", "reformat-download"],
        toolName: "reformat_into_template_download",
        downloadable: true,
      },
    });
    expect(await readFile(destination, "utf-8")).toBe("rendered file");
    expect(tty.stdoutText()).toContain("keep_source");
    expect(tty.stderrText()).toContain("Saved 13 bytes");
    expect(tty.exitCode()).toBeUndefined();
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

const INVOKE_SPEC: LeafCommandSpec = {
  commandPath: ["capability", "write"],
  toolName: "write_capability",
  flags: [
    {
      flag: "--capability",
      prop: "capability",
      kind: "string",
      required: true,
      repeatable: false,
    },
  ],
  inputOnly: ["input"],
  paginated: false,
  followable: true,
  windowedText: false,
  destructive: false,
  confirmPassthrough: true,
  inputSchema: {
    type: "object",
    properties: {
      capability: { type: "string" },
      confirm: { type: "boolean" },
    },
    required: ["capability"],
  },
};

type FakeTty = {
  context: Context;
  exitCode: () => number | string | undefined;
  stderrText: () => string;
  stdoutText: () => string;
};

/** A Context whose stdin/stdout are in-process TTY-flagged streams. */
const makeTtyContext = ({
  serverUrl,
  stdinData,
  isTTY,
}: {
  serverUrl: string;
  stdinData: string;
  isTTY: boolean;
}): FakeTty => {
  const stdin = Object.assign(new PassThrough(), { isTTY });
  if (stdinData.length > 0) {
    stdin.write(stdinData);
  }
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = Object.assign(new PassThrough(), { isTTY });
  stdout.on("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk.toString());
  });
  const stderr = Object.assign(new PassThrough(), { isTTY });
  stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString());
  });
  const proc = { stdin, stdout, stderr, exitCode: undefined, env: {} };
  const context: Context = {
    // SAFETY: runLeafCommand only reads stdin/stdout/stderr/exitCode off the
    // process; the PassThrough streams satisfy that structural slice.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double for the process slice runLeafCommand reads
    process: proc as unknown as NodeJS.Process,
    configDir: "/tmp/stella-test",
    serverUrl,
    token: "header.payload.sig",
    effectiveGrants: resolveEffectiveGrants({ token: "header.payload.sig" }),
  };
  return {
    context,
    exitCode: () => proc.exitCode,
    stderrText: () => stderrChunks.join(""),
    stdoutText: () => stdoutChunks.join(""),
  };
};

describe("--input composes with flags before server validation (S5.5)", () => {
  // Same class as the capability executor: the schema marks `matter_id`
  // required; --input omits it and the --matter-id flag supplies it. Validating
  // the RAW --input would reject it at `matter_id` before the flag overlays the
  // value, defeating compose for required flag-backed fields.
  const REQUIRED_FLAG_SPEC: LeafCommandSpec = {
    commandPath: ["matter", "delete"],
    toolName: "matter_delete",
    flags: [
      {
        flag: "--matter-id",
        prop: "matter_id",
        kind: "string",
        required: true,
        repeatable: false,
      },
    ],
    inputOnly: [],
    paginated: false,
    followable: true,
    windowedText: false,
    destructive: false,
    inputSchema: {
      type: "object",
      properties: {
        matter_id: { type: "string" },
        confirm: { type: "boolean" },
      },
      required: ["matter_id"],
    },
  };

  test("a required flag-backed path absent from --input but supplied by its flag is accepted", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { input: '{"confirm":true}', matterId: "m1" },
      spec: REQUIRED_FLAG_SPEC,
    });
    server.stop();
    expect(tty.exitCode()).toBeUndefined();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.args).toEqual({ confirm: true, matter_id: "m1" });
  });
});

// `--input '<json>'`, `--input @file` and `--input -` are exercised end to end
// in cli-commands.test.ts. What is left here is how they FAIL: a source the CLI
// could not read, and a payload of the wrong shape, both of which must name
// what to fix rather than fall through as an empty object.
describe("--input source failures", () => {
  const collect = () => {
    const stderrChunks: string[] = [];
    return {
      writers: {
        stdout: () => undefined,
        stderr: (text: string) => stderrChunks.push(text),
      },
      stderrText: () => stderrChunks.join(""),
    };
  };

  test("an unreadable @<path> names the file it could not read", async () => {
    const sink = collect();
    expect(
      (
        await parseInputObject({
          inputRaw: "@/nonexistent/args.json",
          writers: sink.writers,
        })
      ).isErr(),
    ).toBe(true);
    expect(sink.stderrText()).toContain(
      "--input could not read file /nonexistent/args.json",
    );
  });

  test("a non-object or malformed payload is rejected by shape, not by schema", async () => {
    const sink = collect();
    expect(
      (
        await parseInputObject({ inputRaw: "[1,2]", writers: sink.writers })
      ).isErr(),
    ).toBe(true);
    expect(sink.stderrText()).toContain("--input must be a JSON object.");

    const broken = collect();
    expect(
      (
        await parseInputObject({ inputRaw: "{oops", writers: broken.writers })
      ).isErr(),
    ).toBe(true);
    expect(broken.stderrText()).toContain("--input is not valid JSON.");
  });
});

describe("--file <path> (local bytes into the tool's base64 prop)", () => {
  /** `create_template` as generated: the host `file` reference is absent here. */
  const TEMPLATE_CREATE_SPEC: LeafCommandSpec = {
    commandPath: ["template", "create"],
    toolName: "create_template",
    flags: [
      stringFlag("name"),
      {
        flag: "--docx-base64",
        prop: "docx_base64",
        kind: "string",
        required: false,
        repeatable: false,
      },
    ],
    inputOnly: [],
    paginated: false,
    followable: true,
    windowedText: false,
    destructive: false,
    localFileBase64Prop: "docx_base64",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        docx_base64: { type: "string", maxLength: 262_144 },
      },
    },
  };

  const writeDocx = async (bytes: number): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-leaf-docx-"));
    docxDirs.push(dir);
    const file = path.join(dir, "engagement-letter.docx");
    const content = Buffer.alloc(bytes, "a");
    content.write("PK", 0, "binary");
    await writeFile(file, content);
    return file;
  };

  const docxDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(
      docxDirs.splice(0).map(async (dir) => {
        await rm(dir, { recursive: true, force: true });
      }),
    );
  });

  test("the file travels as docx_base64: the same call an MCP host could make", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    const file = await writeDocx(2048);
    await runLeafCommand({
      context: tty.context,
      flags: { name: "Engagement letter", file, confirm: true },
      spec: TEMPLATE_CREATE_SPEC,
    });
    server.stop();
    const args = server.calls[0]?.args ?? {};
    expect(Object.keys(args).toSorted()).toEqual(["docx_base64", "name"]);
    expect(Buffer.from(String(args["docx_base64"]), "base64").byteLength).toBe(
      2048,
    );
  });

  test.each(["constructor", "__proto__"])(
    "local bytes retain the own declared %s field",
    async (prop) => {
      const server = startConfirmGateServer();
      const tty = makeTtyContext({
        serverUrl: server.url,
        stdinData: "",
        isTTY: false,
      });
      const file = await writeDocx(2048);
      try {
        await runLeafCommand({
          context: tty.context,
          flags: { file, input: JSON.stringify({ confirm: true }) },
          spec: {
            ...TEMPLATE_CREATE_SPEC,
            flags: [],
            localFileBase64Prop: prop,
            inputSchema: {
              type: "object",
              properties: {
                [prop]: { type: "string", maxLength: 262_144 },
                confirm: { type: "boolean" },
              },
            },
          },
        });
        expect(server.calls).toHaveLength(1);
        const args = server.calls[0]?.args ?? {};
        expect(Object.keys(args)).toEqual(["confirm", prop]);
        expect(Buffer.from(String(args[prop]), "base64").byteLength).toBe(2048);
        expect(tty.stderrText()).toBe("");
      } finally {
        server.stop();
      }
    },
  );

  test("a 300 KB DOCX is refused before any call, naming the cap", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    const file = await writeDocx(300 * 1024);
    await runLeafCommand({
      context: tty.context,
      flags: { name: "Engagement letter", file },
      spec: TEMPLATE_CREATE_SPEC,
    });
    server.stop();
    expect(server.calls).toHaveLength(0);
    expect(tty.exitCode()).toBe(EXIT_CODES.validation);
    expect(tty.stderrText()).toContain("262144 base64 characters");
    expect(tty.stderrText()).toContain("'file' reference");
  });

  test("--file beside an explicit --docx-base64 is a usage error, not a silent winner", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    const file = await writeDocx(512);
    await runLeafCommand({
      context: tty.context,
      flags: { file, docxBase64: "QUJD" },
      spec: TEMPLATE_CREATE_SPEC,
    });
    server.stop();
    expect(server.calls).toHaveLength(0);
    expect(tty.exitCode()).toBe(EXIT_CODES.validation);
    expect(tty.stderrText()).toContain("--file and --docx-base64");
  });

  test("a leaf that declares no local-file prop ignores the flag key entirely", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    const { localFileBase64Prop: _prop, ...withoutLocalFile } =
      TEMPLATE_CREATE_SPEC;
    await runLeafCommand({
      context: tty.context,
      flags: { name: "x", file: "/nonexistent.docx", confirm: true },
      spec: withoutLocalFile,
    });
    server.stop();
    expect(server.calls[0]?.args).toEqual({ name: "x" });
  });
});

describe("--schema", () => {
  const SCHEMA_SPEC: LeafCommandSpec = {
    commandPath: ["matter", "list"],
    toolName: "list_matters",
    flags: [stringFlag("matter_id")],
    inputOnly: [],
    paginated: false,
    followable: true,
    windowedText: false,
    destructive: false,
    inputSchema: {
      type: "object",
      properties: { matter_id: { $ref: "#/$defs/id" } },
      $defs: { id: { type: "string", format: "uuid" } },
    },
  };

  test("prints the input schema on stdout, exits 0, and calls nothing", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { schema: true },
      spec: SCHEMA_SPEC,
    });
    server.stop();
    expect(server.calls).toHaveLength(0);
    expect(tty.exitCode()).toBe(EXIT_CODES.ok);
    expect(tty.stderrText()).toBe("");
    // `$defs` are expanded, so what is printed is what `--input` validates
    // against rather than an opaque `$ref`.
    expect(JSON.parse(tty.stdoutText())).toEqual({
      type: "object",
      properties: { matter_id: { type: "string", format: "uuid" } },
    });
  });

  test("answers without a credential: a schema is not the server's to hand out", async () => {
    const tty = makeTtyContext({
      serverUrl: "http://unused.invalid",
      stdinData: "",
      isTTY: false,
    });
    const signedOut: Context = {
      ...tty.context,
      token: undefined,
      effectiveGrants: resolveEffectiveGrants({}),
    };
    await runLeafCommand({
      context: signedOut,
      flags: { schema: true },
      spec: SCHEMA_SPEC,
    });
    expect(tty.stderrText()).not.toContain("Not signed in");
    expect(tty.stdoutText()).toContain('"type": "object"');
  });
});

describe("confirm passthrough (capability write)", () => {
  let previous: ReturnType<typeof boundCapabilityCatalog>;
  beforeEach(() => {
    previous = boundCapabilityCatalog();
    bindCapabilityCatalog({
      status: "bound",
      digest: "a".repeat(64),
      discard: async () => {
        await Promise.resolve();
      },
    });
  });
  afterEach(() => {
    bindCapabilityCatalog(previous);
  });

  test("--yes injects confirm: true upfront (single call)", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { capability: "clauses.categories.delete", yes: true },
      spec: INVOKE_SPEC,
    });
    server.stop();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.args["confirm"]).toBe(true);
    expect(tty.exitCode()).toBeUndefined();
    expect(tty.stdoutText()).toContain("done");
  });

  test("confirmation_required at a TTY prompts, then retries once with confirm", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "y\n",
      isTTY: true,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { capability: "clauses.categories.delete" },
      spec: INVOKE_SPEC,
    });
    server.stop();
    expect(server.calls).toHaveLength(2);
    expect(server.calls[0]?.args["confirm"]).toBeUndefined();
    expect(server.calls[1]?.args["confirm"]).toBe(true);
    expect(tty.exitCode()).toBeUndefined();
    expect(tty.stdoutText()).toContain("done");
  });

  test("a declined prompt is terminal: exit 7, one aborted line, no envelope render", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "n\n",
      isTTY: true,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { capability: "clauses.categories.delete" },
      spec: INVOKE_SPEC,
    });
    server.stop();
    expect(server.calls).toHaveLength(1);
    expect(tty.exitCode()).toBe(EXIT_CODES.aborted);
    expect(tty.stderrText()).toContain("aborted");
    // The original confirmation_required envelope is NOT rendered on top.
    expect(tty.stderrText()).not.toContain("error:");
  });

  test("non-TTY without --yes keeps today's behavior: exit 7, no prompt, no retry", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "",
      isTTY: false,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { capability: "clauses.categories.delete" },
      spec: INVOKE_SPEC,
    });
    server.stop();
    expect(server.calls).toHaveLength(1);
    expect(tty.exitCode()).toBe(EXIT_CODES.aborted);
  });

  test("--no-input never prompts at a TTY: fails closed (exit 7, --yes required)", async () => {
    const server = startConfirmGateServer();
    const tty = makeTtyContext({
      serverUrl: server.url,
      stdinData: "y\n",
      isTTY: true,
    });
    await runLeafCommand({
      context: tty.context,
      flags: { capability: "clauses.categories.delete", noInput: true },
      spec: INVOKE_SPEC,
    });
    server.stop();
    // Only the initial call; the confirmation prompt is refused, not answered.
    expect(server.calls).toHaveLength(1);
    expect(tty.exitCode()).toBe(EXIT_CODES.aborted);
    expect(tty.stderrText()).toContain("--yes is required");
  });
});

describe("request-id receipt helpers", () => {
  const GOOD_ID = "req_0123456789abcdef0123456789abcdef";
  // An untrusted server smuggling ANSI escape sequences into the receipt.
  const ANSI_ID = "req_\u001B]0;pwned\u0007\u001B[31mabcdef0123456789";

  test("errorEnvelope parses a well-formed error.requestId", () => {
    const envelope = errorEnvelope({
      error: { code: "not_found", message: "gone", requestId: GOOD_ID },
    });
    expect(envelope?.requestId).toBe(GOOD_ID);
  });

  test("errorEnvelope tolerates a missing/non-string requestId", () => {
    expect(
      errorEnvelope({ error: { code: "not_found", message: "gone" } })
        ?.requestId,
    ).toBeUndefined();
    expect(
      errorEnvelope({
        error: { code: "not_found", message: "gone", requestId: 7 },
      })?.requestId,
    ).toBeUndefined();
  });

  test("errorEnvelope drops a malformed or ANSI-laced requestId entirely", () => {
    for (const bad of [ANSI_ID, "req_UPPERCASE0123", "req_short", "nope", ""]) {
      expect(
        errorEnvelope({
          error: { code: "not_found", message: "gone", requestId: bad },
        })?.requestId,
        JSON.stringify(bad),
      ).toBeUndefined();
    }
  });

  test("requestIdLine dims on a TTY and stays plain on a pipe", () => {
    expect(requestIdLine(GOOD_ID, false)).toBe(`request id: ${GOOD_ID}\n`);
    const tty = requestIdLine(GOOD_ID, true);
    expect(tty).toContain(`request id: ${GOOD_ID}`);
    expect(tty).not.toBe(`request id: ${GOOD_ID}\n`);
  });
});

describe("scopePreflightFailure: the hint must survive a re-parse", () => {
  const segment = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");

  const tokenGranting = (scope: string): string =>
    `${segment({ alg: "EdDSA", typ: "JWT" })}.${segment({
      exp: Math.floor(Date.now() / 1000) + 3600,
      scope,
      sub: "user-1",
    })}.sig`;

  test.each([
    { granted: "stella:read", required: "law_read", admitted: true },
    { granted: "stella:law_read", required: "law_read", admitted: true },
    { granted: "stella:law_read", required: "read", admitted: false },
    { granted: "stella:search", required: "law_read", admitted: false },
  ])(
    "scope preflight reads $granted for $required",
    ({ granted, required, admitted }) => {
      const result = scopePreflightFailure({
        scope: required,
        effectiveGrants: resolveEffectiveGrants({
          token: tokenGranting(granted),
        }),
      });
      expect(result === undefined).toBe(admitted);
      expect(
        scopeGranted({
          effectiveGrants: resolveEffectiveGrants({
            token: tokenGranting(granted),
          }),
          scope: required,
        }),
      ).toBe(admitted);
      if (!admitted) {
        expect(result?.scope).toBe(`stella:${required}`);
      }
    },
  );

  for (const admitted of [false, true]) {
    test(`curated execution follows effective server grants when token claims ${admitted ? "deny" : "allow"}`, async () => {
      const server = startConfirmGateServer();
      const tty = makeTtyContext({
        serverUrl: server.url,
        stdinData: "",
        isTTY: false,
      });
      const token = tokenGranting(
        admitted ? "stella:read" : "stella:matters_write",
      );
      try {
        await runLeafCommand({
          context: {
            ...tty.context,
            token,
            effectiveGrants: resolveEffectiveGrants({
              token,
              registry: {
                grantedScopes: admitted
                  ? ["stella:matters_write"]
                  : ["stella:read"],
              },
            }),
          },
          flags: { input: '{"confirm":true}' },
          spec: { ...specWith([]), scope: "matters_write" },
        });
        expect(server.calls).toHaveLength(admitted ? 1 : 0);
        if (admitted) {
          expect(tty.exitCode()).toBeUndefined();
          expect(tty.stderrText()).toBe("");
        } else {
          expect(tty.exitCode()).toBe(EXIT_CODES.auth);
          expect(tty.stderrText()).toContain("stella:matters_write");
        }
      } finally {
        server.stop();
      }
    });
  }

  test("current server grants override token claims and login retains the selected server", () => {
    const failure = scopePreflightFailure({
      scope: "billing_write",
      effectiveGrants: resolveEffectiveGrants({
        token: tokenGranting("stella:billing_write"),
        registry: { grantedScopes: ["openid", "stella:read"] },
      }),
      serverUrl: "https://tenant.example",
    });
    expect(failure).toEqual({
      type: "missing-scope",
      scope: "stella:billing_write",
      loginCommand:
        "stella auth login --scopes stella:read,stella:billing_write --server https://tenant.example",
    });
    expect(
      scopePreflightFailure({
        scope: "billing_write",
        effectiveGrants: resolveEffectiveGrants({
          token: tokenGranting("stella:read"),
          registry: { grantedScopes: ["stella:billing_write"] },
        }),
      }),
    ).toBeUndefined();
    if (failure === undefined) {
      throw new TypeError("Missing scope evidence required");
    }
    expect(commandUnavailableMessage(failure)).toContain(
      "stella:billing_write",
    );
    expect(commandUnavailableMessage(failure)).toContain(failure.loginCommand);
  });

  test("login hints quote the selected server as one shell argument", () => {
    const failure = scopePreflightFailure({
      scope: "billing_write",
      effectiveGrants: resolveEffectiveGrants({
        token: tokenGranting("stella:read"),
      }),
      serverUrl: "https://tenant.example/?q=a'b",
    });
    expect(failure?.loginCommand).toBe(
      "stella auth login --scopes stella:read,stella:billing_write --server 'https://tenant.example/?q=a'\\''b'",
    );
  });

  // The hint used to echo every granted scope, identity scopes included, so
  // following it re-ran login without `offline_access` and left the session
  // with no refresh token. `--scopes` now takes resource scopes only, and the
  // hint has to be a command that flag actually accepts.
  test("emits resource scopes only, and parseScopesFlag accepts them", () => {
    const failure = scopePreflightFailure({
      additionalScopes: ["templates"],
      scope: "documents_write",
      effectiveGrants: resolveEffectiveGrants({
        token: tokenGranting(
          "openid profile email offline_access stella:read stella:documents_write",
        ),
      }),
    });

    expect(failure).toBeDefined();
    const scopesArgument =
      failure?.loginCommand.split(" --scopes ").at(1) ?? "";
    expect(scopesArgument).toBe(
      "stella:read,stella:documents_write,stella:templates",
    );

    const reparsed = parseScopesFlag(scopesArgument);
    expect(Result.isOk(reparsed)).toBe(true);
    if (Result.isOk(reparsed)) {
      expect(reparsed.value).toContain("stella:templates");
      for (const identityScope of CLI_IDENTITY_SCOPES) {
        expect(reparsed.value).not.toContain(identityScope);
      }
    }
  });
});

describe("toolErrorLines", () => {
  const FLAGS = new Set(["matter_id", "entity_id"]);

  test("an unknown tool stays distinct from disabled features and version incompatibility", () => {
    expect(
      toolErrorLines(
        {
          code: "unknown_tool",
          message: "Unknown tool: invoke_capability",
          hint: undefined,
          issues: [],
        },
        { command: "matter archive" },
      ),
    ).toEqual(["Command 'matter archive' is unknown to this server."]);
  });

  test("a lone issue repeating the summary folds into one line naming the flag", () => {
    expect(
      toolErrorLines(
        {
          message:
            "Provide matter_id to list tasks, or task_id to read one task",
          hint: undefined,
          issues: [
            {
              path: "matter_id",
              message:
                "Provide matter_id to list tasks, or task_id to read one task",
            },
          ],
        },
        { command: "task list", flagPaths: FLAGS },
      ),
    ).toEqual([
      "error: Provide matter_id to list tasks, or task_id to read one task (--matter-id)",
    ]);
  });

  test("distinct issues list one per line; only real flags become flags, input-only and nested paths stay paths", () => {
    expect(
      toolErrorLines(
        {
          message: "Invalid input",
          hint: "Fix the fields",
          issues: [
            { path: "entity_id", message: "Invalid UUID" },
            { path: "values", message: "Expected an object" },
            { path: "values.title", message: "Expected string" },
            { path: "", message: "Body too large" },
          ],
        },
        { command: "task list", flagPaths: FLAGS },
      ),
    ).toEqual([
      "error: Invalid input",
      "  --entity-id: Invalid UUID",
      "  values: Expected an object",
      "  values.title: Expected string",
      "  Body too large",
      "hint: Fix the fields",
    ]);
  });

  test("an issue code renders beside its reason, so each legal hold names its scope", () => {
    const envelope = errorEnvelope({
      error: {
        code: "legal_hold_active",
        message: "Deletion is blocked by an active legal hold",
        hint: "Release the hold first",
        issues: [
          {
            path: "hold-1",
            code: "matter",
            message: "2026-10-01T00:00:00.000Z",
          },
          {
            path: "hold-2",
            code: "entity",
            message: "2026-10-02T00:00:00.000Z",
          },
          { path: "hold-3", code: 7, message: "2026-10-03T00:00:00.000Z" },
        ],
      },
    });
    expect(envelope?.issues).toEqual([
      { path: "hold-1", code: "matter", message: "2026-10-01T00:00:00.000Z" },
      { path: "hold-2", code: "entity", message: "2026-10-02T00:00:00.000Z" },
      { path: "hold-3", message: "2026-10-03T00:00:00.000Z" },
    ]);
    expect(
      envelope === null
        ? []
        : toolErrorLines(envelope, {
            command: "matter delete",
            flagPaths: FLAGS,
          }),
    ).toEqual([
      "error: Deletion is blocked by an active legal hold",
      "  hold-1: 2026-10-01T00:00:00.000Z [matter]",
      "  hold-2: 2026-10-02T00:00:00.000Z [entity]",
      "  hold-3: 2026-10-03T00:00:00.000Z",
      "hint: Release the hold first",
    ]);
  });
});

test("verification limit envelopes retain recovery metadata and select their exit class", () => {
  const expectedExits = {
    [MODEL_RUN_CAP_CODES.active]: EXIT_CODES.server,
    [MODEL_RUN_CAP_CODES.daily]: EXIT_CODES.usageLimited,
  } as const satisfies Record<ModelRunCapCode, number>;
  for (const code of Object.values(MODEL_RUN_CAP_CODES)) {
    for (const retryable of [true, false]) {
      const error = {
        code,
        message: "Verification run limit reached",
        hint: "Check verification runs before starting another run.",
        retryable,
        issues: [],
      };
      const payload = { error };
      expect(errorEnvelope(payload)).toEqual({
        ...error,
        requestId: undefined,
      });
      expect(classifyToolError(payload)).toBe(expectedExits[code]);
      expect(toolErrorLines(error, { command: "verification run" })).toEqual([
        `error: ${error.message}`,
        `hint: ${error.hint}`,
      ]);
    }
  }
});

for (const format of ["jsonl", "json"] as const) {
  test(`--all ${format} reports rendering time without awaited API time`, async () => {
    let now = 0;
    let page = 0;
    const durations: number[] = [];
    const output: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body = v.parse(
          v.object({
            method: v.exactOptional(v.string()),
            id: v.exactOptional(v.number()),
          }),
          await request.json(),
        );
        const lifecycle = respondToMcpLifecycle(body);
        if (lifecycle !== null) {
          return lifecycle;
        }
        now += 1000;
        page += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  items: [{ id: page }],
                  nextCursor: page === 1 ? "page-two" : null,
                }),
              },
            ],
          },
        });
      },
    });
    const tty = makeTtyContext({
      serverUrl: server.url.origin,
      stdinData: "",
      isTTY: false,
    });
    try {
      await streamOrRenderAllPages({
        context: tty.context,
        command: "matter list",
        writers: {
          stdout: (text) => {
            output.push(text);
            now += 3;
          },
          stderr: (text) => {
            throw new TypeError(`Unexpected error output: ${text}`);
          },
        },
        format,
        textPath: undefined,
        itemsKey: "items",
        baseArgs: {},
        serverUrl: server.url.origin,
        token: "opaque-token",
        toolName: "list_items",
        cursorInto: (base, cursor) => ({ ...base, cursor }),
        now: () => now,
        reportOutputDuration: (durationMs) => {
          durations.push(durationMs);
        },
      });
      expect(page).toBe(2);
      expect(output.join("")).toMatch(/"id":\s*1/u);
      expect(output.join("")).toMatch(/"id":\s*2/u);
      expect(durations).toEqual([format === "jsonl" ? 6 : 3]);
      expect(now).toBe(2000 + (format === "jsonl" ? 6 : 3));
    } finally {
      await server.stop(true);
    }
  });
}
