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

const OWNED_METERING = `import { authorizeHandlerRunSize, ownedActionMetering } from "@/api/lib/api-handlers";
`;

for (const { form, body } of [
  {
    form: "written into the check",
    body: `authorizeHandlerRunSize({ metering: ownedActionMetering({ metering: { actionType: "background", modelTask: "chat" }, orgAIConfig }) });`,
  },
  {
    form: "worked out before it and passed in shorthand",
    body: `const start = async () => { const metering = ownedActionMetering({ metering: { actionType: "background", modelTask: "chat" }, orgAIConfig }); return await authorizeHandlerRunSize({ metering, estimatedUnits: metering === null ? 0 : 1 }); };`,
  },
  {
    form: "worked out before it under another name",
    body: `const spent = { actionType: "background", modelTask: "chat" }; const start = () => authorizeHandlerRunSize({ metering: ownedActionMetering({ metering: spent }) });`,
  },
]) {
  test(`the metering of an action a computer may run is read when it is ${form}`, () => {
    expect(
      enumerateConditionalOperations({ file, text: OWNED_METERING + body }),
    ).toEqual([
      {
        file,
        line: 2,
        checker: "authorizeHandlerRunSize",
        metering: { actionType: "background", modelTask: "chat" },
      },
    ]);
  });
}

for (const { form, body, refusal } of [
  {
    form: "none",
    body: "authorizeHandlerRunSize({ estimatedUnits: 1 });",
    refusal: "lacks metering",
  },
  {
    form: "a wrapper handed none",
    body: "authorizeHandlerRunSize({ metering: ownedActionMetering({ orgAIConfig }) });",
    refusal: "lacks metering",
  },
  {
    form: "a parameter in shorthand",
    body: `const metering = { actionType: "chat" }; const start = ({ metering }) => authorizeHandlerRunSize({ metering });`,
    refusal: "cannot resolve metering",
  },
  {
    form: "a loop variable in shorthand",
    body: `const metering = { actionType: "chat" }; for (const metering of all) { authorizeHandlerRunSize({ metering }); }`,
    refusal: "cannot resolve metering",
  },
  {
    form: "a binding that can change",
    body: `let metering = { actionType: "chat" }; authorizeHandlerRunSize({ metering });`,
    refusal: "cannot resolve metering",
  },
  {
    form: "a destructured binding",
    body: "const { metering } = config; authorizeHandlerRunSize({ metering });",
    refusal: "cannot resolve metering",
  },
  {
    form: "the answer of an unrelated function",
    body: `authorizeHandlerRunSize({ metering: otherMetering({ metering: { actionType: "chat" } }) });`,
    refusal: "cannot resolve otherMetering",
  },
]) {
  test(`a check handed ${form} is refused, never left out of the census`, () => {
    expect(() =>
      enumerateConditionalOperations({ file, text: OWNED_METERING + body }),
    ).toThrow(refusal);
  });
}
