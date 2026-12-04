import { panic } from "better-result";
import type * as v from "valibot";

type ToolInputSource<TSchema extends v.GenericSchema> = {
  readonly inputSchemaSource: { readonly advertisedSchema: TSchema };
};

/**
 * Arguments for a direct call to a tool handler, checked against the input
 * schema the tool advertises: a renamed or removed input fails typecheck
 * where a harness still sends it, instead of a validation error at run time.
 */
export const mcpToolArgs = <
  TSchema extends v.GenericSchema<Record<string, unknown>>,
>(
  _definition: ToolInputSource<TSchema>,
  args: v.InferInput<TSchema>,
): Record<string, unknown> => args;

/** The definition a tool set registers under `name`, with its own types. */
export const mcpToolDefinition = <
  TSet extends { readonly definitions: readonly { readonly name: string }[] },
  const TName extends TSet["definitions"][number]["name"],
>(
  set: TSet,
  name: TName,
): Extract<TSet["definitions"][number], { readonly name: TName }> =>
  set.definitions.find(
    (
      definition,
    ): definition is Extract<
      TSet["definitions"][number],
      { readonly name: TName }
    > => definition.name === name,
  ) ?? panic(`The tool set registers no ${name}`);

/**
 * A tool name widened to `string`, for a call that sends what the tool's
 * schema refuses (a retired alias, a null the tool tolerates, an unknown code)
 * to test how the tool answers it. A literal name gets the advertised input
 * type at `handleMcpToolCall`; `reason` keeps this exemption visible at the
 * call that takes it.
 */
export const uncheckedMcpToolName = (name: string, _reason: string): string =>
  name;
