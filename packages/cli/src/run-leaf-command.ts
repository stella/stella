import { panic, Result } from "better-result";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { text as readStreamText } from "node:stream/consumers";

import {
  parseDecimalToken,
  parseIntegerToken,
} from "@stll/agent-input/numeric-token";

import {
  actionAdmissionRefusalLines,
  actionAdmissionRefusalOutput,
  readCliActionAdmissionRefusal,
} from "./action-admission-refusal.js";
import { scopePreflightFailure } from "./auth/command-scopes.js";
import { parseIds } from "./batch/ids.js";
import type { Context } from "./context.js";
import { expandSchemaDefs } from "./expand-schema-defs.js";
import { flagKey } from "./flag-name.js";
import { kebabCase } from "./generate-route-map.js";
import { normalizeInputKeyCasing } from "./input-key-casing.js";
import {
  LOCAL_FILE_FLAG,
  LOCAL_FILE_FLAG_KEY,
  localFileLimits,
  readLocalFileAsBase64,
} from "./local-file-flag.js";
import {
  callTool,
  type CallToolResult,
  type McpClientError,
} from "./mcp-client.js";
import {
  EXIT_CODES,
  type ExitCode,
  FEATURE_DISABLED_ERROR_CODES,
  mapHttpStatusExit,
  MAX_ALL_BYTES,
  MAX_ALL_ITEMS,
  MAX_ALL_PAGES,
  resolveMcpErrorCodeExit,
} from "./mcp-constants.js";
import {
  buildRenderPlan,
  jsonlLine,
  MERGED_TEXT_PATH,
  type OutputFormat,
  type RenderPlan,
  renderPlanExitCode,
  renderResult,
  selectFormat,
  terminalWidth,
  valueAtPath,
  writePageWarning,
  type Writers,
} from "./output.js";
import {
  pageEndOf,
  shouldReportStop,
  STOPPED_NOTICE,
  withLastPageEnd,
} from "./page-end.js";
import { RESERVED_FLAG_KEYS } from "./reserved-flag-keys.js";
import type {
  CompositeView,
  FlagSpec,
  LeafCommandSpec,
} from "./route-types.js";
import { saveDownload, type SaveDownloadOptions } from "./save-download.js";
import { timingDuration, timingEnd } from "./timing.js";
// The generic executor every generated leaf command dispatches through (spec 051
// S3/S4). It builds the tool-args object from parsed flags (or the `--input`
// escape hatch), runs the client-side scope precheck, confirms destructive ops,
// calls the MCP endpoint (following cursors under `--all`, bounded by the
// ceilings), and renders the result. Exit codes are set on `process.exitCode`
// directly so stricli's `??=` never overrides them.
import { commandUnavailableMessage } from "./unavailable-command.js";

export { flagKey } from "./flag-name.js";
export { RESERVED_FLAG_KEYS } from "./reserved-flag-keys.js";

/**
 * Whether a parsed flag value counts as caller-provided when overlaying flags
 * onto `--input`. A scalar flag is provided iff it is not `undefined`. An
 * omitted optional variadic flag parses to `[]` (Stricli) rather than
 * `undefined`, and the CLI has no way to pass an explicit empty array, so an
 * empty repeatable value means "left off" — treating it as provided would
 * overwrite an array supplied through `--input` with `[]`. Both command
 * executors route through here so they cannot diverge on this.
 */
export const flagValueProvided = (
  flagSpec: Pick<FlagSpec, "repeatable">,
  value: unknown,
): boolean => {
  if (value === undefined) {
    return false;
  }
  return !(flagSpec.repeatable && Array.isArray(value) && value.length === 0);
};

type LeafFlags = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (value: unknown, key: string): string | null => {
  if (!isRecord(value)) {
    return null;
  }
  const field = value[key];
  return typeof field === "string" ? field : null;
};

/** One window's text at the leaf's declared path; an absent one is empty. */
const asStringAtPath = (value: unknown, path: string): string => {
  const found = valueAtPath(value, path);
  return typeof found === "string" ? found : "";
};

const arrayField = (value: unknown, key: string): readonly unknown[] => {
  if (!isRecord(value)) {
    return [];
  }
  const field = value[key];
  return Array.isArray(field) ? field : [];
};

/** Bind a command's `Context` streams to the output layer's `Writers`. */
export const writersFor = (context: Context): Writers => ({
  stdout: (text) => {
    context.process.stdout.write(text);
  },
  stderr: (text) => {
    context.process.stderr.write(text);
  },
});

export const setExit = (context: Context, code: ExitCode): void => {
  context.process.exitCode = code;
};

/** Apply the exit class a rendered plan decides, if it decides one. */
const setPlanExit = (context: Context, plan: RenderPlan): void => {
  const code = renderPlanExitCode(plan);
  if (code !== undefined) {
    setExit(context, code);
  }
};

// Read all of stdin to a string (the `@-` / `--input -` escape hatch). Consumes
// `process.stdin` to EOF so the published CLI runs under plain Node.
const readAllStdin = async (): Promise<string> =>
  await readStreamText(process.stdin);

/** Apply gh-style `@file`/`@-`/`@@` sugar to a string flag value (spec S3). */
const resolveStringValue = async (
  raw: string,
): Promise<Result<string, string>> => {
  if (raw.startsWith("@@")) {
    return Result.ok(raw.slice(1));
  }
  if (raw === "@-") {
    return Result.ok((await readAllStdin()).replace(/\n$/u, ""));
  }
  if (raw.startsWith("@")) {
    const path = raw.slice(1);
    const read = await Result.tryPromise({
      try: async () => await readFile(path, "utf-8"),
      catch: (cause) => cause,
    });
    if (Result.isError(read)) {
      return Result.err(`could not read file ${path}`);
    }
    return Result.ok(read.value);
  }
  return Result.ok(raw);
};

export const setPath = (
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): void => {
  const segments = path.split(".");
  let node = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] ?? "";
    const next = Object.hasOwn(node, segment) ? node[segment] : undefined;
    if (isRecord(next)) {
      node = next;
    } else {
      const created: Record<string, unknown> = {};
      Object.defineProperty(node, segment, {
        value: created,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      node = created;
    }
  }
  Object.defineProperty(node, segments.at(-1) ?? path, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

/**
 * True when `path` (dot form, e.g. `body.workspaceId`) already resolves to a
 * defined value inside `target`. Used to decide whether a required flag is
 * satisfied by the `--input` JSON when the flag itself is unset (the flag and
 * the JSON compose; see `runLeafCommand`/`runCapabilityCommand`).
 */
const hasInputPath = (
  target: Record<string, unknown>,
  path: string,
): boolean => {
  const segments = path.split(".");
  let node: unknown = target;
  for (const segment of segments) {
    if (!isRecord(node) || !Object.hasOwn(node, segment)) {
      return false;
    }
    node = node[segment];
  }
  return node !== undefined;
};

const parseBoundedInt = (
  spec: FlagSpec,
  raw: string,
): Result<number | string, string> => {
  const parsed = parseIntegerToken(raw);
  // Localized spellings remain the server normalizer's responsibility; unsafe integers cannot be sent without losing precision.
  if (parsed.isErr()) {
    return parsed.error.reason === "unsafe-integer"
      ? Result.err(`${spec.flag} expects a safe integer`)
      : Result.ok(raw);
  }
  const value = parsed.value;
  if (spec.range !== "clamp" && spec.min !== undefined && value < spec.min) {
    return Result.err(`${spec.flag} must be >= ${spec.min}`);
  }
  if (spec.range !== "clamp" && spec.max !== undefined && value > spec.max) {
    return Result.err(`${spec.flag} must be <= ${spec.max}`);
  }
  return Result.ok(value);
};

const parseBoundedNumber = (
  spec: FlagSpec,
  raw: string,
): Result<number | string, string> => {
  const parsed = parseDecimalToken(raw);
  // Do not coerce an empty token to zero; unresolved spellings go to the server normalizer.
  if (parsed.isErr()) {
    return Result.ok(raw);
  }
  const value = parsed.value;
  if (spec.range !== "clamp" && spec.min !== undefined && value < spec.min) {
    return Result.err(`${spec.flag} must be >= ${spec.min}`);
  }
  if (spec.range !== "clamp" && spec.max !== undefined && value > spec.max) {
    return Result.err(`${spec.flag} must be <= ${spec.max}`);
  }
  return Result.ok(value);
};

/** stricli gives string values for scalar flags; guard against anything else. */
const asFlagString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const coerceArrayFlag = async (
  flagSpec: FlagSpec,
  value: unknown,
): Promise<Result<unknown, string>> => {
  const raw: string[] = [];
  for (const element of Array.isArray(value) ? value : []) {
    const asString = asFlagString(element);
    if (asString === null) {
      return Result.err(`${flagSpec.flag} values must be strings`);
    }
    raw.push(asString);
  }
  if (flagSpec.kind === "string-array") {
    if (/(?:^|[._])ids$|Ids$/u.test(flagSpec.prop)) {
      return parseIds(raw);
    }
    return Result.ok(raw);
  }
  if (flagSpec.kind === "enum-array") {
    return Result.ok(raw);
  }
  const ints: (number | string)[] = [];
  for (const element of raw) {
    const parsed = parseBoundedInt(flagSpec, element);
    if (Result.isError(parsed)) {
      return parsed;
    }
    ints.push(parsed.value);
  }
  return Result.ok(ints);
};

/** Coerce one parsed flag value to its JSON tool-arg value (spec S3). */
const coerceFlagValue = async (
  flagSpec: FlagSpec,
  value: unknown,
): Promise<Result<unknown, string>> => {
  if (flagSpec.kind === "boolean") {
    return Result.ok(value === true);
  }
  if (
    flagSpec.kind === "string-array" ||
    flagSpec.kind === "enum-array" ||
    flagSpec.kind === "int-array"
  ) {
    return coerceArrayFlag(flagSpec, value);
  }

  const raw = asFlagString(value);
  if (raw === null) {
    return Result.err(`${flagSpec.flag} expects a value`);
  }
  if (flagSpec.kind === "nullable-string") {
    if (raw === "null") {
      return Result.ok(null);
    }
    const resolved = await resolveStringValue(raw);
    return resolved;
  }
  if (flagSpec.kind === "string") {
    const resolved = await resolveStringValue(raw);
    return resolved;
  }
  if (flagSpec.kind === "int") {
    return parseBoundedInt(flagSpec, raw);
  }
  if (flagSpec.kind === "number") {
    return parseBoundedNumber(flagSpec, raw);
  }
  // Enum spellings are normalized and validated at the shared server boundary.
  return Result.ok(raw);
};

type ArgsResult =
  { ok: true; args: Record<string, unknown> } | { ok: false; message: string };

type ComposeInputFromFlagsOptions<T extends FlagSpec> = {
  base: Record<string, unknown>;
  flagPath: (flagSpec: T) => string;
  flagSpecs: readonly T[];
  flags: LeafFlags;
};

export const composeInputFromFlags = async <T extends FlagSpec>({
  base,
  flagPath,
  flagSpecs,
  flags,
}: ComposeInputFromFlagsOptions<T>): Promise<ArgsResult> => {
  for (const flagSpec of flagSpecs) {
    const path = flagPath(flagSpec);
    const key = flagKey(flagSpec);
    const value = Object.hasOwn(flags, key) ? flags[key] : undefined;
    if (!flagValueProvided(flagSpec, value)) {
      continue;
    }
    const coerced = await coerceFlagValue(flagSpec, value);
    if (Result.isError(coerced)) {
      return { ok: false, message: coerced.error };
    }
    setPath(base, path, coerced.value);
  }

  for (const flagSpec of flagSpecs) {
    if (flagSpec.required && !hasInputPath(base, flagPath(flagSpec))) {
      return { ok: false, message: `missing required flag ${flagSpec.flag}` };
    }
  }

  return { ok: true, args: base };
};

/**
 * Overlay parsed value flags onto `base` (spec S3). `base` is the args object
 * built from `--input` (or `{}` when no `--input` was given): each SET flag is
 * coerced and written at its `prop` path, so an explicit flag WINS over the same
 * path in the JSON. A required flag is satisfied either by being set or by
 * already being present in `base`, so `--input` can carry it. Exported for tests.
 */
export const buildArgsFromFlags = async (
  spec: LeafCommandSpec,
  flags: LeafFlags,
  base: Record<string, unknown> = {},
): Promise<ArgsResult> =>
  await composeInputFromFlags({
    base,
    flagPath: (flagSpec) => flagSpec.prop,
    flagSpecs: spec.flags,
    flags,
  });

export const parseInputObject = async ({
  inputRaw,
  writers,
}: {
  inputRaw: string;
  writers: Writers;
}): Promise<Result<Record<string, unknown>, "invalid-input">> => {
  let jsonText: string;
  if (inputRaw === "-") {
    jsonText = await readAllStdin();
  } else if (inputRaw.startsWith("@")) {
    const read = await Result.tryPromise({
      try: async () => await readFile(inputRaw.slice(1), "utf-8"),
      catch: (cause) => cause,
    });
    if (Result.isError(read)) {
      writers.stderr(`--input could not read file ${inputRaw.slice(1)}\n`);
      return Result.err("invalid-input");
    }
    jsonText = read.value;
  } else {
    jsonText = inputRaw;
  }

  const parsed = Result.try((): unknown => JSON.parse(jsonText));
  if (Result.isError(parsed)) {
    writers.stderr("--input is not valid JSON.\n");
    return Result.err("invalid-input");
  }
  if (!isRecord(parsed.value)) {
    writers.stderr("--input must be a JSON object.\n");
    return Result.err("invalid-input");
  }
  // Parse only. Value flags overlay their paths next, then the shared server
  // boundary normalizes and validates the composed object. Validating here
  // would reject lenient agent spellings before that canonical reader sees
  // them.
  return Result.ok(parsed.value);
};

export const loadValidatedInput = async ({
  context,
  flags,
  writers,
}: {
  context: Context;
  flags: Record<string, unknown>;
  writers: Writers;
}): Promise<Result<Record<string, unknown>, "invalid-input">> => {
  const inputRaw = flags[RESERVED_FLAG_KEYS.input];
  const parsed =
    typeof inputRaw === "string"
      ? await parseInputObject({ inputRaw, writers })
      : Result.ok<Record<string, unknown>>({});
  if (Result.isError(parsed)) {
    setExit(context, EXIT_CODES.validation);
  }
  return parsed;
};

export const confirmDestructive = async ({
  context,
  flags,
  writers,
  label,
  operation = "destructive",
}: {
  context: Context;
  flags: LeafFlags;
  writers: Writers;
  label: string;
  operation?: "destructive" | "approval";
}): Promise<"proceed" | "aborted"> => {
  if (flags[RESERVED_FLAG_KEYS.yes] === true) {
    return "proceed";
  }
  // --no-input never prompts and fails closed: a destructive op (or a
  // confirm-required retry) needs --yes when prompting is disabled (spec 049 §3).
  if (flags[RESERVED_FLAG_KEYS.noInput] === true) {
    writers.stderr(
      `refusing to prompt '${label}' with --no-input; --yes is required\n`,
    );
    return "aborted";
  }
  if (!context.process.stdin.isTTY) {
    writers.stderr(
      `refusing ${operation === "destructive" ? "destructive op" : "operation requiring approval"} without --yes on non-TTY\n`,
    );
    return "aborted";
  }
  // A TTY confirmation must read a single line: `readAllStdin` waits for EOF,
  // so `y`+Enter would never complete the prompt on a terminal.
  const rl = createInterface({
    input: context.process.stdin,
    output: context.process.stdout,
  });
  const rawAnswer = await rl.question(
    `Run ${operation === "destructive" ? "destructive command" : "command requiring approval"} '${label}'? [y/N] `,
  );
  rl.close();
  const answer = rawAnswer.trim().toLowerCase();
  return answer === "y" || answer === "yes" ? "proceed" : "aborted";
};

export const mapClientErrorExit = (error: McpClientError): ExitCode => {
  if (error.admission !== undefined) {
    return resolveMcpErrorCodeExit(error.admission.code) ?? EXIT_CODES.server;
  }
  if (error.kind === "http") {
    return mapHttpStatusExit(error.httpStatus);
  }
  if (error.kind === "rpc") {
    if (error.rpcCode === -32_602) {
      return EXIT_CODES.validation;
    }
    if (error.rpcCode === -32_601) {
      return EXIT_CODES.notFound;
    }
    return EXIT_CODES.server;
  }
  return EXIT_CODES.server;
};

export const renderClientError = ({
  context,
  error,
  writers,
  format,
}: {
  context: Context;
  error: McpClientError;
  writers: Writers;
  format?: OutputFormat | undefined;
}): void => {
  writers.stderr(
    error.admission === undefined
      ? `${error.message}\n`
      : actionAdmissionRefusalOutput({ refusal: error.admission, format }),
  );
  setExit(context, mapClientErrorExit(error));
};

/**
 * A capability executor returns the capability's output under `result`, its one
 * key (a structured result must be an object, and a capability may return a
 * list). Unwrapped here so a capability page renders like a curated tool's.
 */
const unwrapCapabilityResult = (payload: unknown): unknown =>
  isRecord(payload) &&
  Object.keys(payload).length === 1 &&
  Object.hasOwn(payload, "result")
    ? payload["result"]
    : payload;

export const parsePayload = (result: CallToolResult): unknown => {
  const text = result.content.at(0)?.text ?? "";
  const parsed = Result.try((): unknown => JSON.parse(text));
  return Result.isOk(parsed) ? unwrapCapabilityResult(parsed.value) : undefined;
};

/**
 * One structured issue: dot-path (empty for root), reason, and an optional
 * machine code (a legal-hold refusal names each hold's scope there).
 */
type ErrorIssue = {
  path: string;
  code?: string;
  message: string;
};

/**
 * The structured tool-error envelope:
 * `{ error: { code, message, hint?, issues?, requestId? } }`. `issues` is only
 * present on a `validation_error` and pinpoints the offending fields;
 * `requestId` is the server-side receipt for the failing action, rendered dimly
 * so an operator can correlate it with server logs.
 */
type ErrorEnvelope = {
  code: string;
  message: string;
  hint: string | undefined;
  issues: readonly ErrorIssue[];
  retryable?: boolean;
  retryAfterMs?: number;
  contactUrl?: string;
  requestId: string | undefined;
};

/**
 * Parse the `issues` array off a `validation_error` envelope. Tolerant: a
 * malformed or absent `issues` yields `[]`, and only well-formed
 * `{ path, message }` entries survive, so an older CLI never breaks on a newer
 * server's payload (and a newer CLI never breaks on an older one that omits it).
 */
const parseErrorIssues = (error: Record<string, unknown>): ErrorIssue[] => {
  const raw = error["issues"];
  if (!Array.isArray(raw)) {
    return [];
  }
  const issues: ErrorIssue[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const path = entry["path"];
    const message = entry["message"];
    const code = entry["code"];
    if (typeof path === "string" && typeof message === "string") {
      issues.push(
        typeof code === "string" ? { path, code, message } : { path, message },
      );
    }
  }
  return issues;
};

/**
 * Parse the structured tool-error envelope
 * (`{"error":{"code","message","hint?","issues?","retryable?","retryAfterMs?"}}`) a modern
 * server tags every tool failure with. Unknown fields are ignored, so a newer
 * server that grows the envelope never breaks this parser. Returns `null` for a
 * legacy plain-text or bare-`{code}` error so the caller falls back to today's
 * behavior.
 */
export const errorEnvelope = (payload: unknown): ErrorEnvelope | null => {
  if (!isRecord(payload)) {
    return null;
  }
  const error = payload["error"];
  if (!isRecord(error)) {
    return null;
  }
  const code = error["code"];
  const message = error["message"];
  if (typeof code !== "string" || typeof message !== "string") {
    return null;
  }
  const hint = error["hint"];
  return {
    code,
    message,
    hint: typeof hint === "string" ? hint : undefined,
    issues: parseErrorIssues(error),
    requestId: parseRequestId(error["requestId"]),
    ...(typeof error["retryable"] === "boolean"
      ? { retryable: error["retryable"] }
      : {}),
    ...(typeof error["retryAfterMs"] === "number" &&
    Number.isFinite(error["retryAfterMs"]) &&
    error["retryAfterMs"] >= 0
      ? { retryAfterMs: error["retryAfterMs"] }
      : {}),
    ...(typeof error["contactUrl"] === "string"
      ? { contactUrl: error["contactUrl"] }
      : {}),
  };
};

/**
 * The server mints receipts as `req_` + 32 lowercase-hex chars
 * (apps/api/src/lib/observability/request-context.ts); the range is kept
 * tolerant so a future longer/shorter hex tail still renders. Anything else —
 * in particular a value smuggling ANSI escape sequences from a compromised or
 * untrusted server — is DROPPED entirely, never printed to the terminal.
 */
const REQUEST_ID_SHAPE = /^req_[0-9a-f]{16,64}$/u;

/** A well-formed receipt id, or `undefined` (drop, don't sanitize) otherwise. */
const parseRequestId = (value: unknown): string | undefined =>
  typeof value === "string" && REQUEST_ID_SHAPE.test(value) ? value : undefined;

const RECEIPT_DIM = "\u001B[2m";
const RECEIPT_RESET = "\u001B[0m";

/**
 * The `request id: …` receipt line, dimmed on a TTY and plain on a pipe (so an
 * agent capturing stderr reads a clean, greppable line) after an error envelope.
 * Callers only receive ids that passed {@link parseRequestId}, so the value is
 * terminal-safe by construction.
 */
export const requestIdLine = (requestId: string, isTTY: boolean): string =>
  isTTY
    ? `${RECEIPT_DIM}request id: ${requestId}${RECEIPT_RESET}\n`
    : `request id: ${requestId}\n`;

/**
 * Map a tool `isError` result to an exit class (spec 051 S4). A structured
 * envelope's `error.code` selects the exit class directly from the full
 * code->exit map (validation_error->2, missing_scope->3, feature_disabled->5,
 * not_found->6, confirmation_required->7, rate_limited/unknown_tool/
 * internal_error->4). A legacy server that tags only a bare `code` (or
 * `error.code`) without the full envelope still upgrades a feature-disabled
 * failure from 4 to 5; everything else falls to exit 4. Text is never
 * pattern-matched (it is locale-dependent server output).
 */
export const classifyToolError = (payload: unknown): ExitCode => {
  const envelope = errorEnvelope(payload);
  if (envelope !== null) {
    const mapped = resolveMcpErrorCodeExit(envelope.code);
    if (mapped !== undefined) {
      return mapped;
    }
  }
  if (!isRecord(payload)) {
    return EXIT_CODES.server;
  }
  const code =
    stringField(payload, "code") ?? stringField(payload["error"], "code");
  if (code !== null && FEATURE_DISABLED_ERROR_CODES.has(code)) {
    return EXIT_CODES.featureDisabled;
  }
  return EXIT_CODES.server;
};

/**
 * True when the tool declares a boolean `confirm` gate in its input schema (the
 * destructive delete_* tools and remove_matter_member). The generated flags
 * hide `confirm`; after human approval the reserved --yes flow injects
 * `confirm: true` for a leaf marked destructive.
 */
export const specHasConfirmGate = (spec: LeafCommandSpec): boolean => {
  const properties = spec.inputSchema["properties"];
  return isRecord(properties) && "confirm" in properties;
};

/**
 * The re-run hint for a phase-1 two-phase-handshake response, or `null` when it
 * does not apply. Generic over the response fields (no tool-name special case):
 * a hint is produced only for an `approval_required` status carrying a
 * `confirmation_token`, and only on a TTY (off a pipe the token is already on
 * stdout for the caller to thread back). Exported for unit testing the gate.
 */
export const approvalReRunHint = ({
  isTTY,
  payload,
}: {
  isTTY: boolean;
  payload: unknown;
}): string | null => {
  if (
    !isTTY ||
    !isRecord(payload) ||
    payload["status"] !== "approval_required"
  ) {
    return null;
  }
  const token = stringField(payload, "confirmation_token");
  if (token === null) {
    return null;
  }
  return `To approve after human review: re-run with --confirmation-token ${token}`;
};

/** Resolve the effective `OutputFormat` from the reserved output flags + TTY. */
export const readOutputFormat = (
  flags: LeafFlags,
  context: Context,
): OutputFormat => {
  const output = flags[RESERVED_FLAG_KEYS.output];
  return selectFormat({
    flags: {
      output:
        output === "json" || output === "table" || output === "jsonl"
          ? output
          : undefined,
      json: flags[RESERVED_FLAG_KEYS.json] === true,
      table: flags[RESERVED_FLAG_KEYS.table] === true,
    },
    isTTY: context.process.stdout.isTTY,
  });
};

/**
 * `--schema`: print the command's input JSON schema and stop. The schema is the
 * registry's own, `$defs` expanded the way `--input` validation reads it, so
 * what an agent reads here is exactly what the tool accepts over MCP. Answered
 * before the credential check, because a schema is not the server's to hand out.
 */
export const writeInputSchema = ({
  context,
  inputSchema,
  writers,
}: {
  context: Context;
  inputSchema: Record<string, unknown>;
  writers: Writers;
}): void => {
  const schema = expandSchemaDefs(inputSchema) ?? inputSchema;
  writers.stdout(`${JSON.stringify(schema, null, 2)}\n`);
  setExit(context, EXIT_CODES.ok);
};

/**
 * Validate the hand-parsed reserved flag VALUES (`--output`, `--limit`) up
 * front, so a mistyped value is a loud usage error (exit 2) instead of being
 * silently dropped from the request. Shared by both executors; returns the
 * stderr message naming the flag, or `null` when everything parses.
 */
export const reservedFlagUsageError = (flags: LeafFlags): string | null => {
  const output = flags[RESERVED_FLAG_KEYS.output];
  if (
    typeof output === "string" &&
    output !== "json" &&
    output !== "table" &&
    output !== "jsonl"
  ) {
    return `--output must be one of: json, table, jsonl (got "${output}")`;
  }
  const limit = flags[RESERVED_FLAG_KEYS.limit];
  if (
    typeof limit === "string" &&
    parseIntegerToken(limit, { sign: "unsigned", min: 1 }).isErr()
  ) {
    return `--limit expects a positive integer (got "${limit}")`;
  }
  return null;
};

type AllFailure =
  | { type: "client"; error: McpClientError }
  | { type: "tool"; result: CallToolResult };

type AllOutcome = {
  payload: unknown;
  /**
   * Where `payload` holds its text on a windowed-text walk: the merged
   * `MERGED_TEXT_PATH`, or the leaf's own path when the first window carried
   * no text and is rendered as it came. Undefined for an items walk.
   */
  textPath: string | undefined;
  /** Where a ceiling stopped the walk short of the last page; null when complete. */
  resumeCursor: string | null;
  count: number;
};

/** Adds the page's own note: beside its text, or beside its items. */
const keepPageWarning = (
  warnings: Set<string>,
  page: {
    payload: unknown;
    textPath: string | undefined;
    itemsKey: string | undefined;
  },
): void => {
  const plan = buildRenderPlan({
    ...page,
    singleReadActive: false,
    columns: undefined,
  });
  const warning =
    plan.kind === "windowed-text"
      ? plan.inlineScriptWarning
      : stringField(page.payload, "inlineScriptWarning");
  if (typeof warning === "string") {
    warnings.add(warning);
  }
};

const mergedWarning = (warnings: ReadonlySet<string>) =>
  warnings.size === 0 ? {} : { inlineScriptWarning: [...warnings].join("; ") };

/**
 * Follow `nextCursor` under `--all`, concatenating items/text within ceilings.
 * With a `stream` callback (JSONL mode, spec 049 §3) each item is emitted as it
 * is fetched and NOT accumulated, so memory stays bounded independent of page
 * count; the ceilings and truncation semantics are unchanged. Callers that
 * stream ignore `payload` and read `count`/`resumeCursor`.
 */
const followAll = async ({
  textPath,
  itemsKey,
  baseArgs,
  serverUrl,
  token,
  toolName,
  cursorInto,
  stream,
  requestTimeoutMs,
}: {
  /** Set exactly for a windowed-text leaf; see `LeafCommandSpec.textPath`. */
  textPath: string | undefined;
  itemsKey: string | undefined;
  baseArgs: Record<string, unknown>;
  serverUrl: string;
  token: string;
  /** The tool to call each page (the curated tool or capability executor). */
  toolName: string;
  /** Merge a cursor into the base args for the next page (part-aware for capabilities). */
  cursorInto: (
    base: Record<string, unknown>,
    cursor: string,
  ) => Record<string, unknown>;
  stream?: (item: unknown) => void;
  requestTimeoutMs?: number;
}): Promise<Result<AllOutcome, AllFailure>> => {
  const items: unknown[] = [];
  // Each page states its own; the merged answer needs every one of them.
  const inlineScriptWarnings = new Set<string>();
  let text = "";
  let accumulated: Record<string, unknown> = {};
  let cursor: string | null = null;
  let pages = 0;
  let bytes = 0;
  let streamedCount = 0;

  do {
    const args = cursor === null ? baseArgs : cursorInto(baseArgs, cursor);
    const call = await callTool({
      serverUrl,
      token,
      name: toolName,
      args,
      ...(requestTimeoutMs === undefined
        ? {}
        : { timeoutMs: requestTimeoutMs }),
    });
    if (Result.isError(call)) {
      return Result.err({ type: "client", error: call.error });
    }
    if (call.value.isError === true) {
      return Result.err({ type: "tool", result: call.value });
    }
    const payload = parsePayload(call.value);
    if (isRecord(payload)) {
      accumulated =
        pages === 0 ? payload : withLastPageEnd(accumulated, payload);
    }
    pages += 1;
    keepPageWarning(inlineScriptWarnings, { payload, textPath, itemsKey });

    // A first window without text has nothing to concatenate: render it as
    // it came, so the plan types the absence instead of merging it into "".
    if (
      textPath !== undefined &&
      pages === 1 &&
      typeof valueAtPath(payload, textPath) !== "string"
    ) {
      return Result.ok({ payload, textPath, resumeCursor: null, count: 0 });
    }

    if (textPath !== undefined) {
      const chunk = asStringAtPath(payload, textPath);
      bytes += Buffer.byteLength(chunk);
      text += chunk;
    } else if (itemsKey !== undefined) {
      const pageItems = arrayField(payload, itemsKey);
      bytes += Buffer.byteLength(JSON.stringify(pageItems));
      if (stream !== undefined) {
        for (const item of pageItems) {
          stream(item);
        }
        streamedCount += pageItems.length;
      } else {
        for (const item of pageItems) {
          items.push(item);
        }
      }
    }

    cursor = stringField(payload, "nextCursor");

    const collected = stream === undefined ? items.length : streamedCount;
    if (
      pages >= MAX_ALL_PAGES ||
      collected >= MAX_ALL_ITEMS ||
      bytes >= MAX_ALL_BYTES
    ) {
      break;
    }
  } while (cursor !== null);

  const firstWindow = buildRenderPlan({
    payload: accumulated,
    textPath,
    itemsKey,
    singleReadActive: false,
    columns: undefined,
  });
  const citationFields =
    firstWindow.kind === "windowed-text"
      ? {
          ...(firstWindow.url === undefined ? {} : { url: firstWindow.url }),
          ...mergedWarning(inlineScriptWarnings),
          ...(firstWindow.source_url === undefined
            ? {}
            : { source_url: firstWindow.source_url }),
        }
      : {};

  // The merged windowed payload is the CLI's own shape, flat at
  // `MERGED_TEXT_PATH` whatever path the tool nested its window under.
  const mergedPayload =
    textPath === undefined
      ? {
          ...accumulated,
          ...mergedWarning(inlineScriptWarnings),
          [itemsKey ?? "items"]: items,
          nextCursor: cursor,
        }
      : {
          ...citationFields,
          [MERGED_TEXT_PATH]: text,
          nextCursor: cursor,
        };

  const itemCount = stream === undefined ? items.length : streamedCount;
  const count = textPath === undefined ? itemCount : Buffer.byteLength(text);
  return Result.ok({
    payload: mergedPayload,
    textPath: textPath === undefined ? undefined : MERGED_TEXT_PATH,
    resumeCursor: cursor,
    count,
  });
};

/**
 * Follow `--all` and render the outcome (spec S4 + 049 §3). Shared by both
 * executors: under JSONL it streams items to stdout as fetched; otherwise it
 * accumulates and renders one merged payload. The truncation notice always goes
 * to stderr. `cursorInto` lets a capability thread the cursor into its input
 * part; a curated leaf merges it at the top level.
 */
export const streamOrRenderAllPages = async ({
  context,
  command,
  writers,
  format,
  textPath,
  itemsKey,
  baseArgs,
  serverUrl,
  token,
  toolName,
  cursorInto,
  requestTimeoutMs,
  now = () => performance.now(),
  reportOutputDuration = (durationMs) => timingDuration("output", durationMs),
}: {
  context: Context;
  /** The command as the caller typed it, without the `stella` prefix. */
  command: string;
  writers: Writers;
  format: OutputFormat;
  /** Set exactly for a windowed-text leaf; see `LeafCommandSpec.textPath`. */
  textPath: string | undefined;
  itemsKey: string | undefined;
  baseArgs: Record<string, unknown>;
  serverUrl: string;
  token: string;
  toolName: string;
  cursorInto: (
    base: Record<string, unknown>,
    cursor: string,
  ) => Record<string, unknown>;
  requestTimeoutMs?: number;
  now?: () => number;
  reportOutputDuration?: (durationMs: number) => void;
}): Promise<void> => {
  let outputDurationMs = 0;
  const measureOutput = (render: () => void): void => {
    const started = now();
    render();
    outputDurationMs += now() - started;
  };
  try {
    const streaming = format === "jsonl" && textPath === undefined;
    const outcome = await followAll({
      textPath,
      itemsKey,
      baseArgs,
      serverUrl,
      token,
      toolName,
      cursorInto,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
      ...(streaming
        ? {
            stream: (item: unknown) => {
              measureOutput(() => writers.stdout(jsonlLine(item)));
            },
          }
        : {}),
    });
    if (Result.isError(outcome)) {
      const failure = outcome.error;
      switch (failure.type) {
        case "client":
          measureOutput(() =>
            renderClientError({
              context,
              error: failure.error,
              writers,
              format,
            }),
          );
          return;
        case "tool":
          measureOutput(() =>
            renderToolError({
              context,
              command,
              result: failure.result,
              writers,
              format,
            }),
          );
          return;
        default: {
          failure satisfies never;
          panic("Unknown pagination failure");
        }
      }
    }
    measureOutput(() => {
      if (streaming) {
        writePageWarning(writers, outcome.value.payload);
      } else {
        const plan = buildRenderPlan({
          payload: outcome.value.payload,
          itemsKey,
          textPath: outcome.value.textPath,
          singleReadActive: false,
          columns: undefined,
        });
        renderResult({
          plan,
          format,
          writers,
          allActive: true,
          width: terminalWidth(context),
        });
        setPlanExit(context, plan);
      }
      const { count, payload, resumeCursor } = outcome.value;
      if (shouldReportStop(payload, pageEndOf(payload, resumeCursor))) {
        writers.stderr(STOPPED_NOTICE);
      }
      if (resumeCursor !== null) {
        writers.stderr(
          `--all truncated at ${count} items/pages; resume with --cursor ${resumeCursor}\n`,
        );
      }
    });
  } finally {
    reportOutputDuration(outputDurationMs);
  }
};

/**
 * A wire field the active leaf exposes as a flag (`matter_id`) is what the
 * caller typed (`--matter-id`), so an issue names the flag. A field that
 * only travels inside `--input` (input-only or nested) stays a path.
 */
const issueLocation = (
  path: string,
  flagPaths: ReadonlySet<string> | undefined,
): string => (flagPaths?.has(path) ? `--${kebabCase(path)}` : path);

/** The input paths a leaf's generated flags write to. */
const leafFlagPaths = (
  spec: Pick<LeafCommandSpec, "flags">,
): ReadonlySet<string> => new Set(spec.flags.map((flag) => flag.prop));

/**
 * The stderr lines for a structured tool error: the summary, then one line per
 * field issue, then the hint. A lone issue that only repeats the summary is
 * folded into it (`error: <message> (--flag)`) instead of printing twice.
 */
export const toolErrorLines = (
  envelope: {
    message: string;
    code?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    contactUrl?: string;
    hint: string | undefined;
    issues: readonly ErrorIssue[];
  },
  {
    command,
    flagPaths,
  }: {
    /** The command the caller ran; the server's text names only its tool. */
    command: string;
    flagPaths?: ReadonlySet<string> | undefined;
  },
): string[] => {
  if (envelope.code === "unknown_tool") {
    return [commandUnavailableMessage({ type: "unknown-to-server", command })];
  }
  const admission = readCliActionAdmissionRefusal(envelope);
  if (admission !== undefined) {
    return actionAdmissionRefusalLines(admission);
  }
  const lines: string[] = [];
  const [only] = envelope.issues;
  if (envelope.issues.length === 1 && only?.message === envelope.message) {
    lines.push(
      only.path === ""
        ? `error: ${envelope.message}`
        : `error: ${envelope.message} (${issueLocation(only.path, flagPaths)})`,
    );
  } else {
    lines.push(`error: ${envelope.message}`);
    for (const issue of envelope.issues) {
      const reason =
        issue.code === undefined
          ? issue.message
          : `${issue.message} [${issue.code}]`;
      lines.push(
        issue.path === ""
          ? `  ${reason}`
          : `  ${issueLocation(issue.path, flagPaths)}: ${reason}`,
      );
    }
  }
  if (envelope.hint !== undefined) {
    lines.push(`hint: ${envelope.hint}`);
  }
  return lines;
};

/**
 * Render a tool `isError` result (spec S4). Shared by curated and capability
 * leaves: results never touch stdout on an error path. A structured envelope
 * renders as agent-readable `error:` / issue / `hint:` lines on stderr; a legacy
 * plain-text error falls back to the raw content. Sets the exit class from the
 * envelope code.
 */
export const renderToolError = ({
  context,
  command,
  result,
  writers,
  flagPaths,
  format,
}: {
  context: Context;
  /** The command as the caller typed it, without the `stella` prefix. */
  command: string;
  format?: OutputFormat | undefined;
  result: CallToolResult;
  writers: Writers;
  flagPaths?: ReadonlySet<string> | undefined;
}): void => {
  const errorPayload = parsePayload(result);
  const envelope = errorEnvelope(errorPayload);
  const legalAnswer =
    envelope?.code === "not_found" &&
    isRecord(errorPayload) &&
    isRecord(errorPayload["error"]) &&
    isRecord(errorPayload["error"]["legalAnswer"])
      ? errorPayload["error"]["legalAnswer"]
      : undefined;
  if (legalAnswer && (format === "json" || format === "jsonl")) {
    writers.stderr(`${JSON.stringify(errorPayload)}\n`);
    setExit(context, classifyToolError(errorPayload));
    return;
  }
  const admission = readCliActionAdmissionRefusal(errorPayload);
  if (admission !== undefined && (format === "json" || format === "jsonl")) {
    writers.stderr(
      actionAdmissionRefusalOutput({
        refusal: admission,
        format,
        ...(envelope?.requestId !== undefined
          ? { requestId: envelope.requestId }
          : {}),
      }),
    );
    setExit(context, classifyToolError(errorPayload));
    return;
  }
  if (envelope !== null) {
    for (const line of toolErrorLines(envelope, { command, flagPaths })) {
      writers.stderr(`${line}\n`);
    }
    if (legalAnswer && isRecord(legalAnswer["basis"])) {
      const fields = Object.entries(legalAnswer["basis"]).map(
        ([key, value]) => `${key}=${JSON.stringify(value)}`,
      );
      writers.stderr(`basis ${fields.join(" ")}\n`);
    }
    if (envelope.requestId !== undefined) {
      writers.stderr(
        requestIdLine(envelope.requestId, context.process.stderr.isTTY),
      );
    }
  } else {
    writers.stderr(`${result.content.at(0)?.text ?? "Tool error"}\n`);
  }
  setExit(context, classifyToolError(errorPayload));
};

type RenderCommandResultOptions = {
  context: Context;
  /** The command as the caller typed it, without the `stella` prefix. */
  command: string;
  format: OutputFormat;
  itemsKey: string | undefined;
  /** See `LeafCommandSpec.composite`. */
  composite?: CompositeView | undefined;
  result: CallToolResult;
  /** Set exactly for a windowed-text leaf; see `LeafCommandSpec.textPath`. */
  textPath: string | undefined;
  writers: Writers;
  /** Input paths the leaf exposes as flags, so an issue can name the flag. */
  flagPaths?: ReadonlySet<string> | undefined;
  /** The call asked for one record in full (`--detail full`): render it whole. */
  fullRead?: boolean | undefined;
};

export const renderCommandResult = ({
  context,
  command,
  format,
  itemsKey,
  composite,
  result,
  textPath,
  writers,
  flagPaths,
  fullRead,
}: RenderCommandResultOptions): void => {
  if (result.isError) {
    renderToolError({ context, command, result, writers, flagPaths, format });
    return;
  }
  const payload = parsePayload(result);
  if (payload === undefined) {
    writers.stdout(`${result.content.at(0)?.text ?? ""}\n`);
    return;
  }
  const plan = buildRenderPlan({
    payload,
    itemsKey,
    textPath,
    singleReadActive: false,
    fullRead,
    columns: undefined,
    composite,
  });
  renderResult({
    plan,
    format,
    writers,
    allActive: false,
    width: terminalWidth(context),
  });
  setPlanExit(context, plan);

  // Generic two-phase handshake affordance (driven by the response fields, not
  // any tool name): a phase-1 `approval_required` response carries a
  // `confirmation_token` the human approves before a phase-2 re-run.
  const hint = approvalReRunHint({
    isTTY: context.process.stdout.isTTY,
    payload,
  });
  if (hint !== null) {
    writers.stderr(`${hint}\n`);
  }
};

/**
 * `--save <path>`: write the file the successful result's downloadUrl points
 * to. The JSON answer is already printed; a failed save says why on stderr
 * and sets its own exit code.
 */
export const saveResultDownload = async ({
  context,
  flags,
  result,
  writers,
  fetcher,
}: {
  context: Context;
  flags: LeafFlags;
  result: CallToolResult;
  writers: Writers;
  fetcher?: SaveDownloadOptions["fetcher"];
}): Promise<void> => {
  const savePath = flags[RESERVED_FLAG_KEYS.save];
  if (typeof savePath !== "string" || result.isError === true) {
    return;
  }
  const saved = await saveDownload({
    path: savePath,
    payload: parsePayload(result),
    ...(fetcher === undefined ? {} : { fetcher }),
  });
  if (Result.isError(saved)) {
    writers.stderr(`${saved.error.message}\n`);
    setExit(
      context,
      saved.error.kind === "usage"
        ? EXIT_CODES.validation
        : EXIT_CODES.unexpected,
    );
    return;
  }
  writers.stderr(`Saved ${String(saved.value)} bytes to ${savePath}\n`);
};

/** Run one leaf command end to end. Sets `process.exitCode` per spec S4. */
export const runLeafCommand = async ({
  context,
  flags,
  spec,
}: {
  context: Context;
  flags: LeafFlags;
  spec: LeafCommandSpec;
}): Promise<void> => {
  const writers = writersFor(context);

  if (flags[RESERVED_FLAG_KEYS.schema] === true) {
    writeInputSchema({ context, inputSchema: spec.inputSchema, writers });
    return;
  }

  const { serverUrl, token } = context;
  if (serverUrl === undefined || token === undefined) {
    writers.stderr("Not signed in. Run 'stella auth login' to authenticate.\n");
    setExit(context, EXIT_CODES.auth);
    return;
  }

  // Reserved flag VALUES fail loudly (exit 2) instead of being silently
  // dropped from the request (e.g. `--limit abc`).
  const reservedUsage = reservedFlagUsageError(flags);
  if (reservedUsage !== null) {
    writers.stderr(`${reservedUsage}\n`);
    setExit(context, EXIT_CODES.validation);
    return;
  }

  // `--input` and value flags COMPOSE: the JSON is the base, then each explicit
  // flag overlays its own path on top (flag wins). This lets a required value
  // flag (e.g. --matter-id, advertised on the usage line) coexist with a body
  // passed through --input, instead of forcing the caller to hand-relocate it
  // into the JSON under a different key.
  const parsedInput = await loadValidatedInput({ context, flags, writers });
  if (Result.isError(parsedInput)) {
    return;
  }

  // Responses are camelCase and inputs snake_case; a payload handed back from
  // a list (the natural scripting loop) is accepted under either casing.
  const cased = normalizeInputKeyCasing({
    args: parsedInput.value,
    inputSchema: spec.inputSchema,
  });
  if (cased.status === "conflict") {
    writers.stderr(
      `--input invalid: ${cased.camel} and ${cased.snake} name the same field but were supplied with different values\n`,
    );
    setExit(context, EXIT_CODES.validation);
    return;
  }

  const built = await buildArgsFromFlags(spec, flags, cased.args);
  if (!built.ok) {
    writers.stderr(`${built.message}\n`);
    setExit(context, EXIT_CODES.validation);
    return;
  }
  let args = built.args;

  // `--file <path>`: the bytes an MCP host would attach, read here and sent in
  // the tool's own base64 prop. Nothing about the wire call changes.
  const localFileProp = spec.localFileBase64Prop;
  const localFilePath = flags[LOCAL_FILE_FLAG_KEY];
  if (localFileProp !== undefined && typeof localFilePath === "string") {
    if (
      Object.hasOwn(args, localFileProp) &&
      args[localFileProp] !== undefined
    ) {
      writers.stderr(
        `${LOCAL_FILE_FLAG} and --${kebabCase(localFileProp)} both carry the document; pass one of them\n`,
      );
      setExit(context, EXIT_CODES.validation);
      return;
    }
    const encoded = await readLocalFileAsBase64({
      commandLabel: `stella ${spec.commandPath.join(" ")}`,
      limits: localFileLimits({
        inputSchema: spec.inputSchema,
        prop: localFileProp,
      }),
      path: localFilePath,
      prop: localFileProp,
    });
    if (Result.isError(encoded)) {
      writers.stderr(`${encoded.error}\n`);
      setExit(context, EXIT_CODES.validation);
      return;
    }
    args = { ...args, [localFileProp]: encoded.value };
  }

  if (spec.discriminatorInject !== undefined) {
    args = { ...args, ...spec.discriminatorInject };
  }

  // The shared server boundary owns semantic normalization and strict schema
  // validation for both JSON and flags. Keeping a second client validator here
  // would reject lenient spellings before the canonical reader sees them.

  // Reuse discovery's grant snapshot; decoding the token here could contradict
  // authenticated server evidence.
  const scopeFailure = scopePreflightFailure({
    additionalScopes: spec.additionalScopes,
    scope: spec.scope,
    effectiveGrants: context.effectiveGrants,
    serverUrl,
  });
  if (scopeFailure !== undefined) {
    writers.stderr(`${commandUnavailableMessage(scopeFailure)}\n`);
    setExit(context, EXIT_CODES.auth);
    return;
  }

  const gated = await applyConfirmGates({
    args,
    context,
    flags,
    spec,
    writers,
  });
  if (gated.aborted) {
    setExit(context, EXIT_CODES.aborted);
    return;
  }
  args = gated.args;

  // Windowed-text commands print raw document text by default; only an explicit
  // --json / --output json/jsonl switches them to a structured envelope (spec S4).
  const explicitJson =
    flags[RESERVED_FLAG_KEYS.json] === true ||
    flags[RESERVED_FLAG_KEYS.output] === "json" ||
    flags[RESERVED_FLAG_KEYS.output] === "jsonl";
  const format =
    spec.windowedText && !explicitJson
      ? "table"
      : readOutputFormat(flags, context);
  const renderCall = (result: CallToolResult) => {
    const started = performance.now();
    renderCommandResult({
      context,
      command: spec.commandPath.join(" "),
      format,
      itemsKey: spec.itemsKey,
      composite: spec.composite,
      result,
      textPath: spec.textPath,
      writers,
      flagPaths: leafFlagPaths(spec),
      fullRead: args["detail"] === "full",
    });
    timingEnd("output", started);
  };
  const allActive = spec.paginated && flags[RESERVED_FLAG_KEYS.all] === true;

  // Reserved pagination flags map onto the tool's cursor/limit args (spec S3).
  // Values were validated up front (`reservedFlagUsageError`), so a present
  // `--limit` always parses.
  const cursorFlag = flags[RESERVED_FLAG_KEYS.cursor];
  const limitFlag = flags[RESERVED_FLAG_KEYS.limit];
  if (!allActive && typeof cursorFlag === "string") {
    args["cursor"] = cursorFlag;
  }
  if (typeof limitFlag === "string") {
    args["limit"] = parseIntegerToken(limitFlag, {
      sign: "unsigned",
      min: 1,
    }).unwrap(
      "Reserved pagination limit was validated before building the request",
    );
  }

  if (allActive) {
    await streamOrRenderAllPages({
      context,
      command: spec.commandPath.join(" "),
      writers,
      format,
      textPath: spec.textPath,
      itemsKey: spec.itemsKey,
      baseArgs: args,
      serverUrl,
      token,
      toolName: spec.toolName,
      cursorInto: (base, cursor) => ({ ...base, cursor }),
      ...(spec.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: spec.requestTimeoutMs }),
    });
    return;
  }

  const call = await callTool({
    serverUrl,
    token,
    name: spec.toolName,
    args,
    ...(spec.requestTimeoutMs === undefined
      ? {}
      : { timeoutMs: spec.requestTimeoutMs }),
  });
  if (Result.isError(call)) {
    renderClientError({ context, error: call.error, writers, format });
    return;
  }

  const retried = await maybeConfirmAndRetry({
    args,
    call: call.value,
    context,
    enabled: spec.confirmPassthrough === true,
    flags,
    label: spec.commandPath.join(" "),
    renderCall,
    serverUrl,
    timeoutMs: spec.requestTimeoutMs,
    token,
    toolName: spec.toolName,
    writers,
  });
  if (retried) {
    return;
  }

  renderCall(call.value);
  if (spec.downloadable === true) {
    await saveResultDownload({ context, flags, result: call.value, writers });
  }
};

type ConfirmGateOutcome = { aborted: boolean; args: Record<string, unknown> };

/**
 * Pre-call confirm gates:
 *  - a DESTRUCTIVE leaf prompts (or honors --yes) before any server call and
 *    injects `confirm: true` when the schema declares the gate;
 *  - a confirm-PASSTHROUGH leaf (per-target destructiveness, e.g.
 *    `capability write`) never prompts upfront, but --yes pre-approves the
 *    server's confirmation_required gate by injecting `confirm: true`; without
 *    --yes the post-call prompt-and-retry flow handles it.
 */
const applyConfirmGates = async ({
  args,
  context,
  flags,
  spec,
  writers,
}: {
  args: Record<string, unknown>;
  context: Context;
  flags: LeafFlags;
  spec: LeafCommandSpec;
  writers: Writers;
}): Promise<ConfirmGateOutcome> => {
  if (spec.destructive) {
    const outcome = await confirmDestructive({
      context,
      flags,
      writers,
      label: spec.commandPath.join(" "),
    });
    if (outcome === "aborted") {
      return { aborted: true, args };
    }
    // The human confirmed (or passed --yes): satisfy the server's `confirm`
    // gate so the destructive tool proceeds. Only tools that actually declare
    // the boolean gate get the flag (see `specHasConfirmGate`).
    return specHasConfirmGate(spec)
      ? { aborted: false, args: { ...args, confirm: true } }
      : { aborted: false, args };
  }
  if (
    spec.confirmPassthrough === true &&
    flags[RESERVED_FLAG_KEYS.yes] === true &&
    specHasConfirmGate(spec)
  ) {
    return { aborted: false, args: { ...args, confirm: true } };
  }
  return { aborted: false, args };
};

type ConfirmRetryOptions = {
  args: Record<string, unknown>;
  call: CallToolResult;
  context: Context;
  enabled: boolean;
  flags: LeafFlags;
  label: string;
  renderCall: (result: CallToolResult) => void;
  serverUrl: string;
  timeoutMs: number | undefined;
  token: string;
  toolName: string;
  writers: Writers;
};

/**
 * Confirm-passthrough prompt-and-retry: when a call WITHOUT `confirm` comes
 * back `confirmation_required` for an eligible command and stdin is a TTY, ask
 * the human exactly like the destructive prompt and retry ONCE with
 * `confirm: true`. Returns true when it fully handled the command (rendered a
 * retry result, a retry transport error, or a terminal abort); false lets the
 * caller render the original envelope, so every non-TTY call keeps today's
 * behavior (exit 7). A declined/refused prompt is terminal — one stderr
 * `aborted` line, exit 7, no envelope render on top — matching the pre-call
 * destructive abort flow and the capability executor.
 */
export const maybeConfirmAndRetry = async ({
  args,
  call,
  context,
  enabled,
  flags,
  label,
  renderCall,
  serverUrl,
  timeoutMs,
  token,
  toolName,
  writers,
}: ConfirmRetryOptions): Promise<boolean> => {
  if (
    !enabled ||
    call.isError !== true ||
    args["confirm"] === true ||
    !context.process.stdin.isTTY
  ) {
    return false;
  }
  const envelope = errorEnvelope(parsePayload(call));
  if (envelope?.code !== "confirmation_required") {
    return false;
  }
  const outcome = await confirmDestructive({
    context,
    flags,
    writers,
    label,
  });
  if (outcome !== "proceed") {
    writers.stderr("aborted\n");
    setExit(context, EXIT_CODES.aborted);
    return true;
  }
  const retry = await callTool({
    serverUrl,
    token,
    name: toolName,
    args: { ...args, confirm: true },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (Result.isError(retry)) {
    renderClientError({
      context,
      error: retry.error,
      writers,
      format: readOutputFormat(flags, context),
    });
    return true;
  }
  renderCall(retry.value);
  return true;
};
