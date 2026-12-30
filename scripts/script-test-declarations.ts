import * as v from "valibot";

export const SCRIPT_TEST_INPUTS_PATH = "scripts/script-test-inputs.json";
export const GLOBAL_SCRIPT_TEST_INPUT = "**";
export const TEST_GLOB = "scripts/**/*.test.{ts,sh}";
export type ScriptTestInputMap = Readonly<Record<string, readonly string[]>>;
export type ScriptTestExemptions = Readonly<Record<string, string>>;

export const scriptTestDeclarationsSchema = v.object({
  inputs: v.optional(v.record(v.string(), v.array(v.string()))),
  noTrackedInputs: v.optional(v.record(v.string(), v.string())),
});

export type ScriptTestDeclarations = {
  readonly inputs?: ScriptTestInputMap | undefined;
  readonly noTrackedInputs?: ScriptTestExemptions | undefined;
};

export const hasScriptTestDeclaration = (
  test: string,
  inputs: ScriptTestInputMap,
  exemptions: ScriptTestExemptions,
): boolean => Object.hasOwn(inputs, test) || Object.hasOwn(exemptions, test);

export const scriptTestDeclarationError = (
  tests: readonly string[],
  { inputs = {}, noTrackedInputs = {} }: ScriptTestDeclarations,
): string | undefined => {
  const missing = tests.filter(
    (test) => !hasScriptTestDeclaration(test, inputs, noTrackedInputs),
  );
  if (missing.length === 0) {
    return undefined;
  }
  return [
    `Script tests with undeclared inputs. Add these entries to "inputs" in ${SCRIPT_TEST_INPUTS_PATH}:`,
    ...missing
      .toSorted()
      .map(
        (test) =>
          `  ${JSON.stringify(test)}: ${JSON.stringify([GLOBAL_SCRIPT_TEST_INPUT])},`,
      ),
  ].join("\n");
};
