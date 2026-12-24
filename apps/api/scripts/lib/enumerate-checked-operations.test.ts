import { expect, test } from "bun:test";

import { enumerateConditionalOperations } from "./enumerate-checked-operations";

const file = "apps/api/src/handlers/chat/get-suggested-prompts.ts";

for (const specifier of [
  "@/api/lib/api-handlers",
  "@/api/lib/api-handlers.ts",
  "../../lib/api-handlers",
  "../../lib/api-handlers.ts",
  "../../lib/api-handlers/index.ts",
]) {
  for (const binding of [
    {
      declaration: "{ authorizeHandlerUsage as check }",
      call: "check",
      checker: "authorizeHandlerUsage",
    },
    {
      declaration: "* as handlers",
      call: "handlers.authorizeHandlerRunSize",
      checker: "authorizeHandlerRunSize",
    },
  ] as const) {
    test(`${specifier} preserves the ${binding.checker} census`, () => {
      const text = `import ${binding.declaration} from "${specifier}";\n${binding.call}({ metering: { actionType: "chat" } });`;
      expect(enumerateConditionalOperations({ file, text })).toEqual([
        {
          file,
          line: 2,
          checker: binding.checker,
          metering: { actionType: "chat" },
        },
      ]);
    });
  }
}

test("an unrelated module's same-named checker is not an admission operation", () => {
  expect(
    enumerateConditionalOperations({
      file,
      text: 'import { authorizeHandlerUsage } from "./other";\nauthorizeHandlerUsage({ metering: { actionType: "chat" } });',
    }),
  ).toEqual([]);
});

test("a checker imported through a re-export remains in the admission census", () => {
  const text = `import { checkUsage } from "@/api/tests/fixtures/reexported-checker";
checkUsage({ metering: { actionType: "chat" } });`;
  expect(enumerateConditionalOperations({ file, text })).toEqual([
    {
      file,
      line: 2,
      checker: "authorizeHandlerUsage",
      metering: { actionType: "chat" },
    },
  ]);
});

for (const importedName of ["authorizeHandlerUsage", "checkUsage"]) {
  test(`an injected checker defaulting to ${importedName} remains in the admission census`, () => {
    const declaration =
      importedName === "authorizeHandlerUsage"
        ? "authorizeHandlerUsage"
        : `authorizeHandlerUsage as ${importedName}`;
    const text = `import { ${declaration} } from "@/api/lib/api-handlers";
const createHandler = ({ authorizeUsage = ${importedName} } = {}) =>
  authorizeUsage({ metering: { actionType: "doc_review", modelTask: "chat" } });`;
    expect(enumerateConditionalOperations({ file, text })).toEqual([
      {
        file,
        line: 3,
        checker: "authorizeHandlerUsage",
        metering: { actionType: "doc_review", modelTask: "chat" },
      },
    ]);
  });
}

test("a lane-routed check is read with its flag, from either branch it is written in", () => {
  const text = `import { authorizeHandlerUsageLane } from "@/api/lib/api-handlers";
authorizeHandlerUsageLane({ metering: routed ? { actionType: "chat", laneRouting: true } : { actionType: "chat" } });`;
  expect(enumerateConditionalOperations({ file, text })).toEqual([
    {
      file,
      line: 2,
      checker: "authorizeHandlerUsageLane",
      metering: { actionType: "chat", laneRouting: true },
    },
  ]);
});

test("a metering value bound to its owner's constant is read as written", () => {
  const text = `import { authorizeHandlerRunSize } from "@/api/lib/api-handlers";
authorizeHandlerRunSize({ metering: { actionType: "chat" satisfies typeof ACTION } });`;
  expect(enumerateConditionalOperations({ file, text })).toEqual([
    {
      file,
      line: 2,
      checker: "authorizeHandlerRunSize",
      metering: { actionType: "chat" },
    },
  ]);
});
