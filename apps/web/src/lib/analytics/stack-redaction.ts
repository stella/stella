import { telemetryErrorType } from "./error-diagnostics";

// The deepest error in a `cause` chain carries the stack of the original
// failure site; wrapper classes (boundary telemetry errors) only record
// where they were constructed. `cause` is writable, so third-party code can
// hand us a cycle; the visited set bounds the walk.
const deepestCause = (error: Error): Error => {
  let current = error;
  const seen = new Set<Error>([error]);
  while (current.cause instanceof Error && !seen.has(current.cause)) {
    current = current.cause;
    seen.add(current);
  }
  return current;
};

// Engines disagree on frame syntax: V8 indents frames with `at ` under a
// `<name>: <message>` header, while SpiderMonkey and JavaScriptCore write
// bare `<symbol>@<url>:<line>:<column>` lines and no header at all. Known JSC
// engine labels contain spaces; other callsite labels stay symbol-shaped so
// free-form text cannot ride along as a frame.
const V8_STACK_FRAME_SYNTAX = /^\s+at /u;
const CALLSITE_STACK_FRAME_SYNTAX =
  /^(?:[Aa]sync\*)?(?:[\p{ID_Continue}$.<>[\]#~/]{0,120}|(?:global|module|eval) code)@\S+:\d+:\d+$/u;
// JavaScriptCore reports built-ins as `<symbol>@[native code]`: no location
// to keep, but a genuine stack start.
const CALLSITE_NATIVE_FRAME_SYNTAX =
  /^(?:[Aa]sync\*)?[\p{ID_Continue}$.<>[\]#~/]{0,120}@\[native code\]$/u;
type StackFrameSyntax = "callsite" | "v8";

// A function's name can be computed from data (`{ [title]() {} }`), so only a
// name written as code would write it passes; any other becomes this.
const ANONYMOUS_FUNCTION = "<anonymous>";
const MAX_FUNCTION_NAME_LENGTH = 80;
const V8_FUNCTION_NAME =
  /^(?:async )?(?:new )?[\p{ID_Start}$_#][\p{ID_Continue}$]*(?:\.(?:[\p{ID_Start}$_#][\p{ID_Continue}$]*|<anonymous>))*$/u;
// SpiderMonkey marks a nested function without a name by `/<` or `<`.
const CALLSITE_FUNCTION_NAME =
  /^(?:[Aa]sync\*)?(?:[\p{ID_Start}$_#][\p{ID_Continue}$]*(?:\.[\p{ID_Start}$_#][\p{ID_Continue}$]*|\/?<)*)?$|^(?:global|module|eval) code$/u;

const safeFunctionName = (name: string, syntax: StackFrameSyntax): string =>
  name.length <= MAX_FUNCTION_NAME_LENGTH &&
  (syntax === "v8" ? V8_FUNCTION_NAME : CALLSITE_FUNCTION_NAME).test(name)
    ? name
    : ANONYMOUS_FUNCTION;

// A source location never holds these; text around a forged one does.
const SAFE_FRAME_SOURCE = /^[^\s()<>"'`\\]{1,300}$/u;

// Frames without a source position: built-ins, `Promise.all`, WebAssembly.
const V8_FRAME_WITHOUT_SOURCE =
  /^\s+at (?:.+ )?(?:\((?:native|unknown|<anonymous>|index \d+|wasm:\/\/\S+)\)|<anonymous>)$/u;
const V8_HEADER_TYPE = /^[A-Za-z][\w.-]{0,79}(?=: |\n|$)/u;

/** What the engine wrote above a V8 stack's frames. */
type StackHeader = { name: string; message: string };

/**
 * The lines below a V8 stack's `<name>: <message>` header, or undefined when
 * the header cannot be told from the frames: the message can hold lines that
 * look like frames. The type may differ from `name`, which classes set after
 * the engine wrote the stack; the message has to match exactly.
 */
const linesBelowHeader = (
  stack: string,
  { name, message }: StackHeader,
): readonly string[] | undefined => {
  if (message === "" && V8_STACK_FRAME_SYNTAX.test(stack)) {
    return stack.split("\n");
  }
  const type = V8_HEADER_TYPE.exec(stack)?.[0] ?? name;
  const headers =
    message === ""
      ? [name, type]
      : [`${name}: ${message}`, `${type}: ${message}`, message];
  const header = headers.find(
    (candidate) => candidate !== "" && stack.startsWith(`${candidate}\n`),
  );
  return header === undefined
    ? undefined
    : stack.slice(header.length + 1).split("\n");
};

// Neither callsite engine writes a header, so a stack whose first line is not
// a frame was assembled by hand (a copied message, a rehydrated V8 stack).
// Callsite-shaped lines below such a line are indistinguishable from message
// content, so the whole stack is untrusted.
const startsWithCallsiteFrame = (lines: readonly string[]): boolean => {
  const first = lines.find((line) => line.length > 0);
  return (
    first !== undefined &&
    (CALLSITE_STACK_FRAME_SYNTAX.test(first) ||
      CALLSITE_NATIVE_FRAME_SYNTAX.test(first))
  );
};

const hasOnlyDecimalDigits = (
  value: string,
  start: number,
  end: number,
): boolean => {
  if (start >= end) {
    return false;
  }
  for (let index = start; index < end; index += 1) {
    const code = value.codePointAt(index);
    if (code === undefined || code < 48 || code > 57) {
      return false;
    }
  }
  return true;
};

type StackFrameLocation = {
  lineSeparator: number;
  urlStart: number;
  /** Everything before the source, its function name made safe. */
  prefix: string;
};

const stackFrameLocation = (frame: string): StackFrameLocation | undefined => {
  const frameEnd = frame.endsWith(")") ? frame.length - 1 : frame.length;
  const columnSeparator = frame.lastIndexOf(":", frameEnd - 1);
  const lineSeparator = frame.lastIndexOf(":", columnSeparator - 1);
  if (
    lineSeparator === -1 ||
    !hasOnlyDecimalDigits(frame, lineSeparator + 1, columnSeparator) ||
    !hasOnlyDecimalDigits(frame, columnSeparator + 1, frameEnd)
  ) {
    return undefined;
  }

  if (!V8_STACK_FRAME_SYNTAX.test(frame)) {
    const urlStart = frame.indexOf("@") + 1;
    const name = safeFunctionName(frame.slice(0, urlStart - 1), "callsite");
    return { lineSeparator, urlStart, prefix: `${name}@` };
  }
  const nameStart = frame.indexOf("at ") + 3;
  // The last one: a function name can hold parentheses, a source cannot.
  const sourceSeparator = frame.endsWith(")") ? frame.lastIndexOf(" (") : -1;
  if (sourceSeparator < nameStart) {
    const asyncMark = frame.startsWith("async ", nameStart) ? "async " : "";
    return {
      lineSeparator,
      urlStart: nameStart + asyncMark.length,
      prefix: `    at ${asyncMark}`,
    };
  }
  const name = safeFunctionName(frame.slice(nameStart, sourceSeparator), "v8");
  return {
    lineSeparator,
    urlStart: sourceSeparator + 2,
    prefix: `    at ${name} (`,
  };
};

// Browser frames name asset URLs. Server frames name files, and the path
// above the app root is deployment layout that can name a person (a home
// directory in development).
type StackFrameRuntime = { type: "browser" } | { type: "server"; root: string };

// A file under the app root keeps its app-relative path, so a server chunk
// stays recognizable; any other file (a dependency) keeps its basename.
const serverFramePath = (path: string, root: string): string => {
  const terminator = path.search(/[?#]/u);
  const file = terminator === -1 ? path : path.slice(0, terminator);
  // A literal root prefix does not establish containment across dot segments.
  if (file.split("/").some((segment) => segment === "." || segment === "..")) {
    return file.slice(file.lastIndexOf("/") + 1);
  }
  return file.startsWith(`${root}/`)
    ? file.slice(root.length + 1)
    : file.slice(file.lastIndexOf("/") + 1);
};

const safeFrameSource = (
  source: string,
  runtime: StackFrameRuntime,
): string | undefined => {
  if (runtime.type === "server" && source.startsWith("/")) {
    return serverFramePath(source, runtime.root);
  }
  if (!URL.canParse(source)) {
    return undefined;
  }
  const url = new URL(source);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return undefined;
  }
  const suffix = source.search(/[?#]/u);
  return suffix === -1 ? source : source.slice(0, suffix);
};

const hasFrameLocation = (line: string): boolean =>
  V8_STACK_FRAME_SYNTAX.test(line) && stackFrameLocation(line) !== undefined;

const sanitizeStackFrame = (
  frame: string,
  runtime: StackFrameRuntime,
): string | undefined => {
  const location = stackFrameLocation(frame);
  if (location === undefined) {
    return undefined;
  }
  const { lineSeparator, prefix, urlStart } = location;
  const source = safeFrameSource(frame.slice(urlStart, lineSeparator), runtime);
  return source === undefined || !SAFE_FRAME_SOURCE.test(source)
    ? undefined
    : `${prefix}${source}${frame.slice(lineSeparator)}`;
};

const runtimeStackFrameSyntax = (): StackFrameSyntax | undefined => {
  const stack = new Error("stack syntax probe").stack;
  if (typeof stack !== "string") {
    return undefined;
  }
  const lines = stack.split("\n").filter((line) => line.length > 0);
  if (lines.some((line) => V8_STACK_FRAME_SYNTAX.test(line))) {
    return "v8";
  }
  return lines.some((line) => CALLSITE_STACK_FRAME_SYNTAX.test(line))
    ? "callsite"
    : undefined;
};

// SSR runs on Bun, which has a process working directory: the web app root
// in the image. Browsers have no `process`.
const runtimeStackFrameRuntime = (): StackFrameRuntime =>
  typeof process === "undefined"
    ? { type: "browser" }
    : { type: "server", root: process.cwd() };

type RedactStackFramesOptions = {
  header: StackHeader;
  runtime: StackFrameRuntime;
  stack: string;
  syntax: StackFrameSyntax;
};

const redactStackFrames = ({
  header,
  runtime,
  stack,
  syntax,
}: RedactStackFramesOptions): readonly string[] => {
  const frames: string[] = [];
  const keep = (line: string) => {
    const sanitized = sanitizeStackFrame(line, runtime);
    if (sanitized !== undefined) {
      frames.push(sanitized);
    }
  };
  if (syntax === "callsite") {
    const lines = stack.split("\n");
    if (startsWithCallsiteFrame(lines)) {
      for (const line of lines) {
        if (CALLSITE_STACK_FRAME_SYNTAX.test(line)) {
          keep(line);
        }
      }
    }
    return frames;
  }
  const lines = linesBelowHeader(stack, header);
  if (lines === undefined) {
    return frames;
  }
  for (const line of lines) {
    if (V8_FRAME_WITHOUT_SOURCE.test(line) || hasFrameLocation(line)) {
      keep(line);
      continue;
    }
    // The engine writes one frame a line, so any other line comes from data (a
    // function name with a line break) and nothing below it can be trusted.
    break;
  }
  return frames;
};

export const redactTelemetryStack = ({
  errorType,
  ...options
}: RedactStackFramesOptions & { errorType: string }): string | undefined => {
  const frames = redactStackFrames(options);
  return frames.length === 0
    ? undefined
    : [`${errorType}:`, ...frames].join("\n");
};

const redactedFrames = (error: Error): readonly string[] => {
  const { message, name, stack } = deepestCause(error);
  const syntax = runtimeStackFrameSyntax();
  if (typeof stack !== "string" || syntax === undefined) {
    return [];
  }
  return redactStackFrames({
    header: { message, name },
    runtime: runtimeStackFrameRuntime(),
    stack,
    syntax,
  });
};

const URL_DIRECTORY = /https?:\/\/\S*\/(?=[^/\s]*$)/u;
const SCRIPT_FRAME = /[\w$~-]\.[cm]?[jt]sx?:\d+:\d+\)?$/u;
const MAX_LOGGED_FRAME_LENGTH = 200;

type StackOriginLimits = { frames: number; characters: number };

/**
 * Where an error was thrown, for a log line: the first frames of its original
 * stack, redacted like telemetry stacks and without a web address's host and
 * path. Empty when no frame can be told from the message for certain.
 */
export const redactedStackOrigin = (
  error: unknown,
  limits: StackOriginLimits,
): readonly string[] => {
  if (!(error instanceof Error)) {
    return [];
  }
  const origin: string[] = [];
  let characters = 0;
  for (const redacted of redactedFrames(error)) {
    const frame = redacted.trim().replace(URL_DIRECTORY, "");
    if (
      frame.length > MAX_LOGGED_FRAME_LENGTH ||
      frame.includes("://") ||
      !SCRIPT_FRAME.test(frame)
    ) {
      continue;
    }
    characters += frame.length;
    if (origin.length === limits.frames || characters > limits.characters) {
      break;
    }
    origin.push(frame);
  }
  return origin;
};

const toRedactedTelemetryError = (error: unknown): Error => {
  // oxlint-disable-next-line unicorn/error-message -- the original message is intentionally dropped so telemetry cannot leak PII from the underlying error; the error class is carried in `.name` instead.
  const redacted = new Error("");
  redacted.name = telemetryErrorType(error);
  const frames = error instanceof Error ? redactedFrames(error) : [];
  if (frames.length === 0) {
    // Firefox exposes a lazy stack accessor after deleting the own property.
    // Shadow it explicitly so an unknown engine cannot regenerate an
    // unsanitized stack at SDK read time.
    Object.defineProperty(redacted, "stack", {
      configurable: true,
      value: undefined,
      writable: true,
    });
  } else {
    redacted.stack = [`${redacted.name}:`, ...frames].join("\n");
  }
  return redacted;
};

export const captureRedactedException = (
  error: unknown,
  captureException: (redacted: Error) => void,
): void => {
  captureException(toRedactedTelemetryError(error));
};
