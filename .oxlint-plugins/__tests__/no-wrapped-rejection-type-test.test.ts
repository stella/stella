import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  await lintSingleRule(
    "no-wrapped-rejection-type-test",
    `import { Result, UnhandledException } from "better-result";\n${source}`,
    { plugin: "result-boundary" },
  );

test("rejects instanceof on the error of an unmapped tryPromise", async () => {
  expect(
    await lint(
      [
        "const read = await Result.tryPromise(load);",
        "if (read.isErr() && read.error instanceof NotFoundError) { recover(); }",
        "const chained = read?.error instanceof NotFoundError;",
      ].join("\n"),
    ),
  ).toEqual([3, 4]);
});

test("rejects a tagged-error check on the error of an unmapped try", async () => {
  expect(
    await lint(
      [
        "const parsed = Result.try(() => parse(input));",
        "const missing = NotFoundError.is(parsed.error);",
        "const pending = Result.tryPromise(async () => await load());",
        "void pending.then((read) => read);",
        "const awaited = await Result.tryPromise(async () => await load());",
        'const keyed = NotFoundError.is(awaited["error"]);',
      ].join("\n"),
    ),
  ).toEqual([3, 7]);
});

test("accepts unwrapping the wrapper and testing the cause", async () => {
  expect(
    await lint(
      [
        "const read = await Result.tryPromise(load);",
        "const raised = read.error instanceof UnhandledException ? read.error.cause : read.error;",
        "const wrapped = UnhandledException.is(read.error);",
        "const missing = raised instanceof NotFoundError;",
        "const classified = classify(read.error);",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("accepts type tests on a mapped failure or another Result", async () => {
  expect(
    await lint(
      [
        "const mapped = await Result.tryPromise({ try: load, catch: toLoadError });",
        "const loadFailed = mapped.error instanceof LoadError;",
        "const typed = await loadTyped();",
        "const notFound = NotFoundError.is(typed.error);",
        "let reassigned = await Result.tryPromise(load);",
        "reassigned = await loadTyped();",
        "const unknownShape = reassigned.error instanceof NotFoundError;",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("ignores a Result not imported from better-result", async () => {
  expect(
    await lintSingleRule(
      "no-wrapped-rejection-type-test",
      [
        "const Result = { tryPromise: async (fn) => await fn() };",
        "const read = await Result.tryPromise(load);",
        "const missing = read.error instanceof NotFoundError;",
      ].join("\n"),
      { plugin: "result-boundary" },
    ),
  ).toEqual([]);
});

test("rejects a type test on an alias or a destructured error", async () => {
  expect(
    await lint(
      [
        "const read = await Result.tryPromise(load);",
        "const failure = read.error;",
        "const aliased = failure instanceof NotFoundError;",
        "const { error } = read;",
        "const destructured = NotFoundError.is(error);",
        "const { error: renamed } = await Result.tryPromise(load);",
        "const direct = renamed instanceof NotFoundError;",
      ].join("\n"),
    ),
  ).toEqual([4, 6, 8]);
});

test("accepts a mapper passed through an options binding", async () => {
  expect(
    await lint(
      [
        "const options = { try: load, catch: toLoadError };",
        "const mapped = await Result.tryPromise(options);",
        "const loadFailed = mapped.error instanceof LoadError;",
        "const { error } = mapped;",
        "const destructured = LoadError.is(error);",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("still rejects an options binding without a mapper", async () => {
  expect(
    await lint(
      [
        "const options = { try: load };",
        "const read = await Result.tryPromise(options);",
        "const missing = read.error instanceof NotFoundError;",
      ].join("\n"),
    ),
  ).toEqual([4]);
});
