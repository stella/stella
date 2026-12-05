import { panic } from "better-result";
import type * as v from "valibot";

import type { McpToolHandler } from "@/api/mcp/tool-types";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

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

/** A tool set's definitions and the handlers it dispatches them to. */
type HandledToolSet = {
  readonly definitions: readonly { readonly name: string }[];
  readonly handlers: Readonly<Record<string, McpToolHandler>>;
};

type ToolSetName<TSet extends HandledToolSet> =
  TSet["definitions"][number]["name"];

/**
 * What the named tool of a set accepts, read from the input schema it
 * advertises. A tool without one takes nothing rather than an open record.
 */
export type McpToolSetInput<TSet extends HandledToolSet, TName extends string> =
  Extract<TSet["definitions"][number], { readonly name: TName }> extends {
    readonly inputSchemaSource: {
      readonly advertisedSchema: infer TSchema extends v.GenericSchema<
        Record<string, unknown>
      >;
    };
  }
    ? v.InferInput<TSchema>
    : never;

/** The member of the union `TShape` that `TArgs` is assignable to. */
type MatchingShape<TArgs, TShape> = TShape extends unknown
  ? TArgs extends TShape
    ? TShape
    : never
  : never;

/**
 * `TArgs` when it carries only keys `TShape` declares, at every depth; each
 * key `TShape` lacks becomes `never`, and so does an index signature where
 * `TShape` has none. A plain parameter of type `TShape` would accept a
 * `Record<string, unknown>` for a tool whose inputs are all optional, and an
 * object with extra keys when it is not a fresh literal.
 */
type ExactMcpToolArgs<TArgs, TShape> = unknown extends TShape
  ? TArgs
  : // A branded string is an intersection with an object; it has no keys to
    // check.
    TArgs extends string | number | boolean | bigint | symbol | null | undefined
    ? TArgs
    : string extends keyof TShape
      ? TArgs
      : string extends keyof TArgs
        ? never
        : TArgs extends readonly (infer TElement)[]
          ? TShape extends readonly (infer TShapeElement)[]
            ? readonly ExactMcpToolArgs<TElement, TShapeElement>[]
            : TArgs
          : TArgs extends Date
            ? TArgs
            : TArgs extends object
              ? [MatchingShape<TArgs, TShape>] extends [never]
                ? TArgs
                : {
                    [TKey in keyof TArgs]: TKey extends keyof MatchingShape<
                      TArgs,
                      TShape
                    >
                      ? ExactMcpToolArgs<
                          TArgs[TKey],
                          Exclude<MatchingShape<TArgs, TShape>[TKey], undefined>
                        >
                      : never;
                  }
              : TArgs;

const toolSetHandler = <TSet extends HandledToolSet>(
  set: TSet,
  name: ToolSetName<TSet>,
): McpToolHandler =>
  set.handlers[name] ?? panic(`The tool set registers no ${name} handler`);

/**
 * A set's handler for `TName`, taking exactly the input that tool advertises:
 * the arguments are read as their own type and refused when they carry a key
 * the input lacks or an open index signature.
 */
type DirectMcpToolHandler<
  TSet extends HandledToolSet,
  TName extends ToolSetName<TSet>,
> = <TArgs extends McpToolSetInput<TSet, TName>>(call: {
  args: TArgs & ExactMcpToolArgs<TArgs, McpToolSetInput<TSet, TName>>;
  context: AuthorizedMcpRequestContext;
}) => ReturnType<TSet["handlers"][TName]>;

/**
 * The handler a tool set dispatches `name` to, called directly with the
 * input that tool advertises: a renamed or removed input fails typecheck
 * where a test still sends it, and so does a name the set does not register.
 * The result keeps the type the handler declares.
 */
export function mcpToolHandler<
  TSet extends HandledToolSet,
  const TName extends ToolSetName<TSet>,
>(set: TSet, name: TName): DirectMcpToolHandler<TSet, TName>;
export function mcpToolHandler(
  set: HandledToolSet,
  name: string,
): McpToolHandler {
  return toolSetHandler(set, name);
}

/**
 * The same handler taking any arguments, for a call that sends what the
 * tool's schema refuses (a retired alias, a null the tool tolerates, a value
 * it must reject) to test how the tool answers it. The name is still checked
 * against the set; `reason` keeps this exemption visible at the call.
 */
export function uncheckedMcpToolHandler<
  TSet extends HandledToolSet,
  const TName extends ToolSetName<TSet>,
>(
  set: TSet,
  name: TName,
  reason: string,
): (call: {
  args: Record<string, unknown>;
  context: AuthorizedMcpRequestContext;
}) => ReturnType<TSet["handlers"][TName]>;
export function uncheckedMcpToolHandler(
  set: HandledToolSet,
  name: string,
  _reason: string,
): McpToolHandler {
  return toolSetHandler(set, name);
}
